---
title: "RAG 文档入库架构复盘：为什么放弃 RocketMQ 半消息？"
published: 2026-12-22
description: "从一份 17 行的 CSV 出发，拆解 PostgreSQL 任务表与 RocketMQ 双 Topic 的技术选型。用三张图讲清重复消息、超时接管、分批断点续跑和正式版本回滚。"
tags: [RocketMQ, Spring, PostgreSQL, RAG, 系统设计]
category: 工程实践
draft: false
lang: zh-CN
---

给 [RagentV2](https://github.com/gaoxiaolei-s59/RagentV2) 做知识库时，我在一个集成测试里准备了一份 CSV。除去表头，正好 17 行。我让模型替身给前 16 行都返回了合格的向量，却只给最后一行返回一个浮点数。模型约定的维度是 4096。

这时候，页面上的「重试」该做什么？

如果重新投递整份文档，前 16 条可能又要付一次推理费用。如果每算好一条就直接写进正式表，用户会看到一份缺了最后一行的新版本。再碰上用户连点两次，两个消费者会不会各自算一遍？

我给这个测试定了三个验收条件。

- 同一条试切消息并发到达两次，原文件只打开一次。
- 最后一条失败时，前 16 条的向量能留下，正式表里看不到半份新文档。
- 再点一次重试，模型只收到第 17 条。成功后，17 条一起生效。

另一个[测试](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L173-L185)更奇怪。我先关掉负责发消息的线程池，再让用户点「开始切分」。接口依然要返回一个能查到的任务 ID。

这两个测试把技术选型串了起来。**PostgreSQL 记住系统接下了什么工作、已经完成多少，RocketMQ 把当前阶段的工作交给消费者。** 即使进程突然退出，下一次执行也有依据。

## 一、架构图里的两个按钮

上一篇[消息队列选型](/posts/message-queue-comparison/)聊过打印面单。打印机没回执，面单可能已经打出来了。文档入库也会遇到这种不确定性，区别在于中间还夹着一次人工确认。

![图一，React 请求先提交到 PostgreSQL，立即投递与定时补偿共用发送入口，两个 Topic 分别处理试切和向量化](/tech/rag-rocketmq/architecture.svg)

**第一次点击走左边。** 用户点击「开始切分」，后台从 RustFS 读取原文件，解析、清洗、切块，把结果存成一份可以分页查看的预览。上面那份 CSV 在默认策略下按行组织成 17 条切片。到这里，模型调用次数应该是零。

**第二次点击走右边。** 用户检查表头、字段和切片边界，确认没有问题才点「确认入库」。这次请求沿用同一个 `taskId`，消费者直接读取用户看过的预览，分批送给硅基流动的 `Qwen/Qwen3-VL-Embedding-8B`。全部成功后，再替换正式切片。

这里有个很容易漏掉的状态。`PREVIEW` 是一个可以持续几小时的停留点。用户可能下班了，可能决定调小切片长度，也可能压根不想发布了。调度器如果把所有“还没完成入库”的任务都捞起来，就会在用户确认之前把文档发给模型。

| 用户看到的阶段 | 任务状态变化 | 何时继续 |
| --- | --- | --- |
| 正在切分 | `QUEUED → SPLITTING` | 消费者生成预览 |
| 预览完成 | `PREVIEW` | 等用户确认，预览默认保留 24 小时 |
| 正在入库 | `PENDING → PROCESSING` | 分批生成向量，再发布 |
| 入库完成 | `READY` | 可分页查看正式切片 |
| 切分或入库失败 | `SPLIT_FAILED` 或 `FAILED` | 重新试切，或在有效期内重试入库 |

前端也遵循这套边界。[切片编辑器](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/frontend/src/ChunkEditor.jsx#L50-L119)把任务 ID 放在 `sessionStorage`，在同一标签页刷新后能继续查询。运行期间大约每秒查一次。预览阶段显示 100% 后，确认入库又从 0% 开始，进度条表达的是**当前阶段**的完成度。

## 二、先决定数据放哪，再决定消息怎么发

### 为什么预览要落 PostgreSQL？

一开始很容易把预览想成一份缓存。丢了就重新打开文档切一次，反正原文件还在。直到我把「确认」理解成用户认可了眼前这一批文本，才发现重新计算有风险。

假设用户昨天看过一份按章节切好的手册。夜里服务升级，解析器处理二级标题的逻辑变了。今天再读原文件重切，哪怕文件一字没改，第 17 条的内容也可能已经不同。此时继续沿用昨天的断点，会跳过一批从未计算过的新文本。

所以我把原文件、待确认版本和正式版本分开保存。

| 存储位置 | 保存什么 | 恢复时依赖它做什么 |
| --- | --- | --- |
| RustFS + `knowledge_document` | 文件对象、存储键、文件摘要和文档状态 | 重新读取原文，校验文件版本 |
| `knowledge_chunk_task` | 归属人、参数、上一个正式批次、投递状态、进度 | 判断该由谁继续，能从哪里继续 |
| `knowledge_chunk_preview` | 当前任务的有序切片、正文、位置及已生成的向量 | 用户分页核对，模型按序读取下一批 |
| `knowledge_chunk` | 已发布的切片、向量和批次 ID | 正式列表只展示当前有效版本 |

解析结果也保留文件结构。Markdown 和 Word 可以按标题组织，PDF 保留页码，表格优先保留行的语义。遇到过长的文本，再根据策略细分。这样试切时可以检查一行数据有没有和表头失去联系，也可以回到原文定位某个段落。

### 为什么向量也和业务数据放在一起？

当前最想解决的问题是发布一致性。向量已经写好，任务却还停在上一批，重试会重复计算。任务进度写到了 16，向量只存下 15 条，重试会跳过一条缺数据的切片。把两次写入放在同一个 PostgreSQL 事务里，两个问题可以一起处理。

项目用 pgvector 的 `vector(4096)` 保存向量。假如今天就换成独立向量库，发布时还得处理一边写成功、另一边失败，以及读请求该看哪个版本。等检索规模、延迟目标和索引成本有了实测数据，再评估是否拆出去。**本文的终点是向量和切片入库，聊天检索与近似向量索引还没有启用。**

这个选择会消耗空间。按每个浮点数 4 字节估算，一条 4096 维向量的数值部分是 16 KiB，一万条约 156 MiB。发布后到清理前，预览表和正式表可能同时保留这批向量，光数值就约 312 MiB。这里还没算正文、行开销和数据库日志。这也是为什么快照需要过期清理。

### 都有任务表了，为什么还用 RocketMQ？

完全可以只用数据库。几个后台线程定期领取任务，做完再更新状态，对于低频导入，这个办法值得优先考虑。只要能接受轮询延迟，少运维一套中间件很实惠。

我保留 RocketMQ 的理由是两类工作的瓶颈不同。切分要读对象存储、解压和解析文件，向量化大量时间花在等外部接口。如果给两者一个消费线程池，几个慢模型请求就可能让刚上传的小文件也排在后面。

| 工作 | 默认 Topic | 默认消费组 |
| --- | --- | --- |
| 试切 | `RagentChunkPreviewNormal` | `ragent-chunk-preview-consumer` |
| 向量化 | `RagentChunkEmbeddingNormal` | `ragent-chunk-embedding-consumer` |

[试切监听器](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/mq/ChunkPreviewListener.java)和[向量化监听器](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/mq/ChunkEmbeddingListener.java)各配了两个消费线程。现在可以分别观察积压，模型限流时单独调整向量化并发。两边仍共用数据库、网络和应用资源，拆 Topic 只能隔离一部分竞争。

单 Topic 配合标签过滤和独立消费组也能拆开线程。选两个 Topic，是为了让路由、积压排查和错投检查都直接对应两个业务阶段。换一种 MQ 也得回答接下来这个问题。

## 三、数据库提交了，消息没发出去怎么办？

我最早试过每隔 500 毫秒查一次任务表。请求只写库，调度器读到已提交的任务后发消息。它很好理解，代价是没任务时也要一直查，有任务时还要等下一轮。

把发送那行代码挪进 `@Transactional` 方法里，又会碰到一个先后顺序问题。假设数据库还没提交，消费者就收到了消息。它用另一个数据库连接查任务，查不到，按无效消息处理。接着数据库才提交，页面上从此多出一条没人接的任务。

后来我用了 [RocketMQ 事务消息](https://rocketmq.apache.org/zh/docs/featureBehavior/04transactionmessage/)。生产者先发一条消费者暂时看不到的半消息，收到确认后再执行数据库事务，最后通知 Broker 提交或回滚。如果数据库已经提交，最后一次确认却丢了，Broker 可以回查生产者。我们当时让任务和一条独立的投递凭证一起落库，回查时按事件 ID 找凭证。

这条路能走通。我在联调里让数据库正常提交，再让生产者返回 `UNKNOWN`，Broker 确实发起了回查，文档也顺利切完了。

真正改变选择的是另一个故障。**假如用户点按钮的时候，第一条半消息就发不出去呢？** 在这版实现里，创建任务的本地回调还没执行，用户拿不到任务 ID。文件已经上传好了，稍后补做完全来得及，却得让用户守着页面重试。

| 方案 | MQ 暂时不可用时 | 正常情况下何时发送 |
| --- | --- | --- |
| 定时扫描任务表 | 可以先受理 | 等下一轮扫描 |
| 先发半消息，再建任务 | 首次发送失败时无法建任务 | 本地事务提交后让消息可见 |
| 提交后发普通消息，定时补偿 | 可以先受理 | 提交后立即交给发送线程 |

最后选了第三行，代价是需要自己处理漏发和重复投递。切片本来就要存参数、进度、文件版本和失败原因。再记下这条任务什么时候需要发消息，已经足够把工作找回来。

### 事务监听器可以丢，任务得留下

下面是[创建预览任务](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/KnowledgeChunkServiceImpl.java#L47-L88)的精简写法，略去了文档校验、参数填充和重复请求判断。

```java
@Transactional
public ChunkTaskResponse preview(Long kb, Long doc, ChunkPreviewRequest request) {
    KnowledgeChunkTask task = buildTask(kb, doc, request);
    task.setStatus(ChunkTaskStatus.QUEUED);
    task.setMessageStatus(ChunkMessageStatus.PENDING);
    task.setNextRetryTime(Instant.now());
    tasks.insert(task);

    events.publishEvent(new ChunkTaskMessage(
            task.getId(), ChunkStage.PREVIEW, task.getAttempt()));
    return response(task);
}
```

这里写入的两个状态回答了两个不同的问题。`QUEUED` 表示文件正在等人切，`PENDING` 表示往 MQ 发消息这件事还没办完。两者写在同一行、同一次提交里。数据库一旦提交，后者就足以让调度器找到前者。

`publishEvent` 发的是进程内的 Spring 事件。下面这段[监听代码](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkTaskDispatcher.java#L47-L66)在提交成功后才接到它。

```java
@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
public void afterCommit(ChunkTaskMessage message) {
    try {
        executor.execute(() -> dispatch(message));
    } catch (TaskRejectedException rejected) {
        log.warn("切片投递线程池已满，等待定时补偿 taskId={}",
                message.getTaskId());
    }
}
```

[Spring 的事务事件](https://docs.spring.io/spring-framework/reference/data-access/transaction/event.html)控制监听方法何时执行，线程池负责让 HTTP 请求不用等 Broker 应答。后台线程在数据库事务外调用 `syncSend`，这样等网络响应时也不会一直占用业务事务。

假设进程恰好在提交后、监听器运行前退出。内存里的事件丢了，数据库里的 `PENDING` 还在。调度器下一轮按阶段各取最多 32 条到期任务，走跟监听器相同的发送方法。这就是开头那个[关掉线程池的测试](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L173-L185)验证的事。

这借用了 [Transactional Outbox](https://microservices.io/patterns/data/transactional-outbox.html) 把业务变更和投递意图一起提交的思路。这里能省掉独立消息表，有个重要前提。**同一个任务同一时刻只需要发出当前阶段的一条工作指令。** 如果以后还要让审计、计费、通知三个系统分别重放每一次状态变化，这一行会覆盖历史，那时就该给每个事件单独留一条记录。

### 两个地方都能发，如何避免抢着发？

设想一次很短的交错。事务刚提交，定时扫描恰好读到了这条记录，发送线程也接到了事件。如果两个入口都先查任务再直接调用 MQ，读到的都是待投递，消息就发了两份。

所以两个入口最后都进 [ChunkTaskDispatcher.dispatch](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkTaskDispatcher.java#L68-L100)。先生成一个本次发送独有的 UUID，再执行 [claimSending](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/resources/org/puregxl/ragent/rag/knowledge/mapper/KnowledgeChunkTaskMapper.xml#L5-L28)。扫描只能找到候选任务，更新时还会重新检查阶段、代次和到期时间。

第一位发送者把 `message_status` 改为 `SENDING`，记下自己的令牌，并把下次可领取时间推到 30 秒以后。第二位即使拿着刚才查到的同一行，执行更新时也已经不满足时间条件。只有更新了 1 行的线程才会访问 Broker。

[发送器](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/mq/ChunkMessageSender.java#L30-L43)实际发出的业务载荷很小。以一条试切消息为例。

```json
{
  "taskId": 3001,
  "stage": "PREVIEW",
  "attempt": 0
}
```

消息 Key 是 `3001:PREVIEW:0`，方便串联日志。文件、切片正文、用户登录令牌都不用进队列。消费者用任务 ID 回表，能同时拿到原先保存的选项和最新的执行状态。

## 四、幂等设计要挡住哪几种重复？

### 用户重复点了两次

同一个用户对同一文档连续提交试切，如果当前还有排队或执行中的任务，服务会比较策略、长度、重叠量和清洗选项。参数都相同就返回原任务 ID，不再触发投递。参数不同则提示等待，以免把第一次的结果错当成第二次的预览。

到了确认环节，约束范围变了。两个人可以各自预览同一份文档，但正式版本只有一个。确认请求在事务中锁定父知识库并校验归属、快照有效期和文档版本。已经离开预览状态的同一任务，再次确认时返回当前状态。另一份预览要是撞上正在发布的任务，就得等待。

数据库里还有两条部分唯一索引。读懂它们就能看出两个阶段的并发粒度。

```sql
-- 试切阶段，每个人对一份文档最多保留一个活动任务
CREATE UNIQUE INDEX uq_chunk_split_owner
ON knowledge_chunk_task (document_id, owner_id)
WHERE status IN ('QUEUED', 'SPLITTING');

-- 发布阶段，同一份文档最多有一个入库任务在排队或执行
CREATE UNIQUE INDEX uq_chunk_active_document
ON knowledge_chunk_task (document_id)
WHERE status IN ('PENDING', 'PROCESSING');
```

这里刻意允许用户在一次试切完成后用相同参数再切一次。如果把“文件摘要 + 参数”设成永久唯一键，用户主动要求重新解析的机会也会被挡掉。

### 两个消费者都拿到了消息

一个常见的来源是发送超时。Broker 收到了第一份消息，回执却没有及时到达。生产者到期补发，队列里就可能有两份内容一样的消息。另一个来源是消费者积压。原消息排队超过了等待时间，调度器又补了一份。两份消息最终可以交给两个不同线程。

![图二，消费者 A 和 B 都读到代次 0，只有先更新成功的一方能够开始切分，迟到的发送回执也无法回写](/tech/rag-rocketmq/race.svg)

[ChunkPublisher.run](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkPublisher.java#L47-L77) 先检查消息阶段和监听器是否匹配。即使有人把老的试切消息送进向量化 Topic，也不能触发模型调用。接下来才是比较并交换（CAS）。把试切分支的关键条件展开，大致是这条 SQL。

```sql
UPDATE knowledge_chunk_task
SET status = 'SPLITTING',
    attempt = attempt + 1,
    lease_until = :leaseUntil,
    message_status = 'SENT',
    send_token = NULL,
    next_retry_time = NULL
WHERE id = :taskId
  AND status = 'QUEUED'
  AND attempt = :messageAttempt;
```

两个消费者都能通过前面的查询，只有一个能更新这行数据。成功者把代次从 0 改到 1，然后才打开 RustFS 文件流。另一个更新了 0 行，直接返回。这样可以把重复请求拦在昂贵的解析和模型调用之前。

### 消费者比发送回执更早到达

这里反而要少检查一个条件。注意上面那条 SQL 没要求 `message_status = 'SENT'`。如果要求了，下面这个完全正常的执行顺序会让消费者放弃一条已经送达的消息。

| 时刻 | 发送线程 | 消费线程 |
| --- | --- | --- |
| 10:00:00.000 | 领取发送资格，写入令牌 A | |
| 10:00:00.010 | Broker 已经收到消息 | |
| 10:00:00.015 | 还没来得及回写结果 | 领取任务，进入 `SPLITTING`，代次变成 1 |
| 10:00:00.020 | 准备写入 `SENT` 和下次补投时间 | 正在解析文件 |

这四个时间点是为了说明顺序举的例子。如果最后一次更新只写 `WHERE id = 3001`，就会把已经开始切分的任务重新挂上等待消费的计时器。更糟的是，万一发送线程此时拿到的是超时异常，它还可能给正在执行的任务写上“消息队列暂不可用”。

现在发送线程在写回之前，需要再证明一次自己还持有发送资格。把 [Mapper XML](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/resources/org/puregxl/ragent/rag/knowledge/mapper/KnowledgeChunkTaskMapper.xml#L31-L50) 里的条件展开，试切成功这条更新相当于下面这样。

```sql
UPDATE knowledge_chunk_task
SET message_status = 'SENT',
    send_token = NULL,
    next_retry_time = :until,
    send_failures = 0,
    error_message = NULL
WHERE id = :taskId
  AND status = 'QUEUED'
  AND attempt = :attempt
  AND message_status = 'SENDING'
  AND send_token = :token
```

在刚才的例子里，这条 SQL 更新了 **0 行**。这恰好是正确结果。消费者已经把状态改成 `SPLITTING`，清掉令牌，接过了任务。

既然有 `attempt`，为什么还需要 `send_token`？再换一个顺序。发送线程 A 卡住 30 秒，线程 B 接手补投。此时没有任何消费者领到任务，两个线程看到的 `attempt` 都是 0。只有每次发送单独生成的令牌才能挡住 A 迟到的回执。

三个字段各有用途。`taskId` 标识用户提交的工作，`attempt` 区分先后领取它的执行者，`send_token` 区分同一代次里先后拿到发送权的线程。把它们混成一个“重试次数”，就无法描述两次补发但尚未有人消费的情况。

## 五、重试机制里有几只时钟？

我会先查任务表。只看队列积压，很难分清这份 PDF 还没发出去，还是已经有人在解析。

```sql
SELECT status, message_status, attempt, send_failures,
       next_retry_time, lease_until, embedded, total
FROM knowledge_chunk_task
WHERE id = :taskId
```

| 看到的状态 | 该看哪个时间 | 到期后怎么做 |
| --- | --- | --- |
| 排队，投递为 `PENDING` | `next_retry_time` | 尝试首次发送或重试 |
| 排队，投递为 `SENDING` | 发送资格保留 30 秒 | 新发送者换一个令牌接手 |
| 排队，投递为 `SENT` | 等待消费 120 秒 | 仍无人领取就补投 |
| `SPLITTING` 或 `PROCESSING` | `lease_until`，执行租约 5 分钟 | 重新排队，交给下一个消费者 |

这些取值来自[投递代码](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkTaskDispatcher.java)和[调度配置](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/config/ChunkWorkerConfiguration.java)。扫描完一轮再等 30 秒，每个阶段每轮最多取 32 条。到期表示可以被重新领取，具体什么时候轮到它，还取决于调度器、积压量和网络耗时。

### 发不出去和发出后没人接，计数方式不同

每次调用 `syncSend`，应用只把 `SEND_OK` 当作成功。抛出异常、返回空结果，或者拿到 `FLUSH_DISK_TIMEOUT`，都会走发送失败分支。即使没有拿到成功回执，消息也有可能已经到了 Broker，所以上一节的消费幂等仍然必要。

连续失败后的四次等待分别是 **30、60、120、300 秒**。如果首次发送在 10:00:00，忽略网络耗时和扫描等待，后四次最早能在 10:00:30、10:01:30、10:03:30、10:08:30 发出。第五次依然失败，就把投递和当前业务阶段标记为失败。用户能看到结果，系统也不会每隔几秒就去撞一次不可用的 Broker。

有一条例外很容易看漏。每次都收到 `SEND_OK`，但一直没有消费者领取，成功回写会把连续发送失败数清零。等待 120 秒后就能再投，**这条路径没有五次封顶**。如果所有消费者都停了，补投还会增加积压。我会先查对应消费组是否存活，再看最早一条未领取任务等待了多久。仅盯着发送失败率，可能一切正常。

手动重试入库也有一个小细节。向量化消息投递耗尽时，可能还有一份旧消息在路上，尚无人消费过它。[重新提交逻辑](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/KnowledgeChunkServiceImpl.java#L135-L179)会先把代次加一，让旧消息失效。否则用户刚点重试，上一轮迟到的消息就可能抢走新任务。

### 消费者崩溃后，谁来接手？

假设 A 在 10:00 领取向量化任务，拿到代次 2，10:01 提交完第一批，把租约续到 10:06。随后进程卡住了。10:06 以后调度器发现租约过期，可以把任务改回排队并补发。B 领取后进入代次 3，读取数据库里保存的断点。

如果 A 在 10:07 突然恢复，它还记得代次 2。提交下一批向量、报告失败或发布正式版本时，都要检查数据库里的状态和代次。只要任务已经被收回，A 就不能再覆盖它。

这里真正让 A 失去写入资格的是**任务被收回时的状态变化**。时间到点只允许调度器接管。假如调度器还没扫到，A 也可能抢先提交并续租。

目前没有独立的心跳线程。解析完原文件后续租一次，向量化每提交一批再续一次。单次解析或模型请求超过五分钟时，旧线程和新线程有机会并行工作。数据库可以拒绝旧结果，已经用掉的 CPU 和模型调用费用仍然要付。

### RocketMQ 自己的重投什么时候生效？

两个监听器都配置了 `maxReconsumeTimes = 3`。这个数字经常被理解成“模型失败了会自动再算三遍”。顺着异常路径读一遍就知道差别。

- 监听器执行时有异常直接抛出，例如领取任务时数据库不可用，RocketMQ 可以按消费失败处理。
- 如果模型返回了错误维度，[业务处理代码](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkPublisher.java#L78-L123)会捕获异常，记录 `FAILED`，然后正常返回。用户检查配置、额度或模型响应后，再点重试入库。
- 如果进程直接退出，连失败状态都没来得及写，数据库里依旧是运行中。即使原消息提前重投，也无法通过排队状态的检查，最后靠租约回收。

所以排查一次“为什么没自动重试”，我会先看业务状态是否已经变成 `FAILED`，再看异常有没有从监听器抛出去。

## 六、断点续跑，为什么只需要一个整数？

回到那份 CSV。下面是[集成测试](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L356-L387)里的场景。测试用数据库保存真实进度，用模型替身控制返回值，让第二批第一次调用必定返回错误维度。

![图三，第一批 16 条向量提交成功，第 17 条失败，重试复用前 16 条，只计算最后一条并整体发布](/tech/rag-rocketmq/checkpoint.svg)

`embedded = 16` 有一个比“成功了 16 条”更严格的含义。**从第 1 条到第 16 条，每一条都有已经提交的合法向量，中间没有空洞。** 这个条件成立，才能把一个整数当成断点。

### 第一步，按序读取断点之后的切片

[预览表 Mapper](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/resources/org/puregxl/ragent/rag/knowledge/mapper/KnowledgeChunkPreviewMapper.xml#L19-L32)只取模型需要的正文、主键和序号。下面用命名参数表示这次查询。

```sql
SELECT id, content, chunk_no
FROM knowledge_chunk_preview
WHERE task_id = :taskId
  AND chunk_no > :embedded
ORDER BY chunk_no ASC
LIMIT 16;
```

第一次从 0 开始，取回 1 到 16。再次执行时从 16 开始，只会拿到第 17 条。批次读出来后还要检查序号和总数，避免预览快照有缺口时直接越过缺失行。

### 第二步，在事务外调用模型，在事务里保存进度

[ChunkEmbeddingWorker](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkEmbeddingWorker.java#L37-L75)先调用模型，校验返回向量数量、每条的维度以及数值是否有限，全部合格后才开始这一批的写事务。下面保留了最关键的更新条件。

```java
int start = task.getEmbedded();
int end = start + rows.size();

// 此时本批模型请求已经完成，updates 中的向量已经通过校验。
new TransactionTemplate(transactions).executeWithoutResult(status -> {
    int changed = tasks.update(null, ChunkPublisher.running(task)
            .eq(KnowledgeChunkTask::getEmbedded, start)
            .set(KnowledgeChunkTask::getEmbedded, end)
            .set(KnowledgeChunkTask::getProgress, 5 + 90L * end / task.getTotal())
            .set(KnowledgeChunkTask::getLeaseUntil, Instant.now().plusSeconds(300)));
    if (changed != 1) {
        throw new ClientException("向量化任务已被重新领取");
    }
    previews.updateById(updates, BATCH_SIZE);
});
task.setEmbedded(end);
```

`running(task)` 校验任务 ID、运行状态和代次，额外的 `embedded = start` 约束这次写入必须接在上一个已提交的批次后面。后续向量写入抛异常时，整个事务回滚，进度也跟着回退。事务成功后才更新 Java 对象里的游标。

为什么先写进度也安全？其他连接要等事务提交，才能一起看到这一批的进度和向量。把两条语句拆成两个事务，就有可能在它们之间宕机，让用户永远跳过一批没有保存的向量。

### 第三步，故意让最后一条失败

测试把第一次单条响应设成只有一个数，第二次才返回正常的 4096 维向量。最后实际断言的是每种批次的调用次数。

| 发给模型的内容 | 首次入库 | 手动重试 |
| --- | --- | --- |
| 第 1 到 16 条 | 1 次，已提交 | 0 次 |
| 第 17 条 | 1 次，维度错误 | 1 次，成功 |
| 可见的正式切片 | 0 条，首次发布尚未成功 | 17 条 |

还可以从进度条反推后台在干什么。第一批完成时，`5 + 90 × 16 / 17` 按整数计算是 89%。向量全部写完也只有 95%，还剩一次正式发布。发布事务提交之后才到 100%。

这个例子也解释了为什么暂时按顺序计算。如果以后把一份文档拆给多个线程，第 17 到 32 条先成功，第 1 到 16 条还没完成，把游标直接写成 32 就会永久跳过前半段。那时需要逐批记录完成情况，或者只把游标推到连续成功的最后一条。

### 能恢复到哪一步？和文件断点续传有什么区别？

| 中断位置 | 当前实现能恢复到哪里 |
| --- | --- |
| 同一标签页刷新 | 从保存的任务 ID 继续查询进度 |
| 文件上传到一半断网 | 还没有按字节或分片续传的协议，需要重新上传 |
| 已上传，解析过程中断 | 重新打开对象流解析，不能从 PDF 某一页接着读 |
| 第 16 条已提交，第 17 条失败 | 快照仍有效时，从第 17 条继续 |
| 模型已经返回，写事务尚未提交时进程退出 | 重算最后一批未提交的数据 |
| 全部向量已提交，发布事务失败 | 快照完整且版本仍有效时，可以直接重试发布 |

真正做大文件断点续传时，我会另建上传会话，记录上传 ID、分片编号和每片的校验信息。客户端重连后先查询缺失的分片，传完再合并并校验整份文件。此时才有稳定的文件版本可以交给切片任务。上传按分片恢复，向量化按切片序号恢复，两者的生命周期也不同。

批次大小同样是一项取舍。每批放更多切片能减少网络往返，也会扩大一次故障可能重算的范围。当前单个执行者每次最多发 16 条，遇到多次故障或租约交接，总重复计算量仍可能超过 16 条。数据库事务没法让一次外部模型调用天然具备“恰好一次”的语义。

## 七、向量可以分批存，正式版本为什么要一次换完？

假设知识库里已经发布了版本 A。上午小李做了一份预览 B，没有立刻确认。下午小王把同一份文件按新的切片参数发布成了 C。到了晚上，小李打开旧标签页，点击确认。

这时候校验文件摘要还不够。原文件没改，摘要完全相同。真正变化的是用户预览时所依据的正式版本。

任务创建时会同时记下 `sourceHash` 和 `previousBatchId`。[版本校验](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkAccess.java#L38-L53)会比较文件摘要和当前正式批次。预览 B 记着 A，数据库里已经是 C，系统要求小李重新预览。即使确认时校验通过，向量生成期间知识库配置也可能发生变化，正式发布时还会在锁内再检查一次版本和模型配置。

[发布事务](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkPublisher.java#L124-L175)依次完成四件事。

1. 锁定父知识库，重新校验文档和模型，按任务状态与代次把任务更新为 `READY`。
2. 记录知识库使用的模型和维度，逻辑删除旧版正式切片。
3. 每次从预览表读最多 200 条，检查序号和向量，写入正式表，用任务 ID 作为新的批次 ID。
4. 核对总数，更新文档参数和状态，提交事务。

第一步就写 `READY` 看起来有点早。它能让旧消费者在碰到正式数据之前就因条件不匹配而退出。其他连接要等最后提交才看得见这个状态，后面任何一步抛出异常，前面的更新都跟着回滚。

注意这里的 **200 条和前面的 16 条含义不同**。401 条正式切片会分成 200、200、1 三次批量写入，仍然只有一次事务提交。向量化每批 16 条则各自提交，才能留下独立的恢复点。前者控制单次写入规模，后者决定故障后需要重算多少。

我还特意写了一个[回滚测试](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L491-L504)。先发布一版两条切片的文档，再从新版快照里删掉第二条。发布代码已经执行旧版逻辑删除，也插进了新版第一条，随后才发现快照不完整。最终断言任务失败，重新查正式列表仍然是原来的两条，而且批次 ID 都属于旧版。

这套做法有成本。发布期间会持有父知识库的锁，同一知识库下其他需要这把锁的写操作也会等待。若大文档发布开始拖慢其他操作，我会先量发布事务的时长和锁等待，再考虑让新版提前写到独立批次，最后用短事务切换当前批次指针。那样每个正式查询都得按活动批次过滤，旧批次还得另行回收。

## 八、我会怎样验证这套设计？

只看页面最后显示“成功”，很容易漏掉重复调用模型、旧线程覆盖状态和新旧版本混在一起的问题。下面这些场景都能在项目的 PostgreSQL 集成测试里找到。

| 故障怎么制造 | 除了最终状态，还要检查什么 |
| --- | --- |
| [提交后线程池拒绝执行](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L173-L185) | 不重放 HTTP 请求，扫描任务表就能恢复 |
| [让业务事务回滚](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L187-L199) | 没有消息发出，文档状态没有被改掉 |
| [让两个补偿线程同时扫描](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L219-L231) | 同一时间窗口只增加一次发送，原消息迟到也只读一次文件 |
| [换掉发送令牌再模拟迟到回执](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L232-L247) | 旧发送者写成功和写失败都更新 0 行 |
| [先断开 Broker，再返回刷盘超时](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L248-L277) | 未到重试时间不补发，恢复后能生成预览 |
| [让最后一批返回错误维度](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L356-L387) | 前 16 条只算一次，第 17 条算两次 |
| [耗尽发送重试后手动恢复](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L389-L416) | 旧消息失效，新任务代次能继续执行 |
| [让运行中任务的租约过期](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L506-L535) | 补偿消息携带新的代次，接手后能发布 |

这些测试使用可控的消息和模型替身来制造时序。另有一组[真实 RocketMQ 与 PostgreSQL 联调测试](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/ChunkRocketMqIntegrationTest.java)验证消息能从生产者走到消费者。前者适合稳定重现竞态，后者用来发现 Topic、监听器和消息转换配置上的问题。两者都不能代替真实模型的吞吐量和费用测试。

如果只能保留一条排查习惯，我会先问用户卡在哪个按钮，再拿 `taskId` 查任务行。`QUEUED + SENT` 持续很久，先去看试切消费组。`PROCESSING` 一直停在 89%，先看 `embedded` 和租约。`embedded = total` 却没到 `READY`，就该查发布事务了，没必要先把整份文件重新算一遍。

回到开头那份 CSV。第 17 条失败后，用户只需要点一次重试。让这个按钮值得信任的关键在于，数据库能准确回答两个问题。**已经算到第几条？此刻谁还有资格把结果发布出去？**
