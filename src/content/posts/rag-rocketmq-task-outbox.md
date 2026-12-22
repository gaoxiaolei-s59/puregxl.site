---
title: "数据库提交了，消息没发出去怎么办？一次 RocketMQ 选型复盘"
published: 2026-12-22
description: "给 RAG 文档切片做异步化，我先试了 RocketMQ 事务消息，最后让 PostgreSQL 任务表负责补投。用一次迟到的发送回执和 17 条切片，看看系统能恢复到哪一步。"
tags: [RocketMQ, Spring, PostgreSQL, RAG, 系统设计]
category: 工程实践
draft: false
lang: zh-CN
---

我给文档切片写了一个有点奇怪的集成测试。第一行先关掉发消息的线程池，第二行才模拟用户点击「开始切分」。

按直觉，这次请求应该报错。可我希望用户拿到一个任务 ID，刷新页面还能看到它在排队。等后台恢复，这份文档应该自己开始切分，不用用户再点一次。

为了让这个测试通过，我把已经跑通过回查的 RocketMQ 半消息方案换掉了。现在，**PostgreSQL 提交成功，系统就接下这份工作。** 能立刻发消息就立刻发，发不出去的任务也有地方查、有机会重试，最终失败时能告诉用户是哪一步出了问题。

## 点击一次，系统答应了什么？

上一篇[消息队列选型](/posts/message-queue-comparison/)聊过打面单的例子。打印机没回执，面单可能已经打出来了。给 [RagentV2](https://github.com/gaoxiaolei-s59/RagentV2) 做知识库时，我遇到了相似的问题，而且一次文档入库要面对两次。

用户先点「开始切分」。后台从对象存储读取文件，解析、清洗，保存一份可分页查看的预览。用户可能看完就走，也可能改了切片长度再试一次。只有他点了「确认入库」，我们才把这批文本发给向量模型，最后替换知识库里的正式版本。

这两个按钮决定了系统可以提前做什么。预览排队时可以等，用户确认前绝不能抢先调用模型。新版本生成到一半失败，旧版还得能用。

所以我把试切和向量化分到了两个 Topic，各自有消费组和线程池。模型响应变慢时，预览仍有自己的消费线程。两边共用一条任务记录，用户从头到尾只需记住一个 `taskId`。

## 为什么跑通了半消息，又换回普通消息？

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

最后我选了第三行。切片本来就要存参数、进度、文件版本和失败原因。再记下这条任务什么时候需要发消息，已经足够把工作找回来。

## 如果把监听器删掉，任务还能跑吗？

可以。只要补偿调度器正常、MQ 和消费者恢复可用，代价是多等一轮扫描。这个问题帮我分清了两段代码各自的职责。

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

## 最容易写错的一行，出现在发送成功之后

我一开始主要担心发送失败。把下面这个时序写出来以后，才发现成功路径也得小心。假设任务 3001 的投递代次是 0。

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

反过来，同一条消息送到两个消费者手里时，靠的是[消费端的条件更新](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkPublisher.java#L47-L76)。两个线程都可能读到 `QUEUED` 和代次 0，只有一个能把任务改成 `SPLITTING` 并把代次加到 1。另一个看到更新行数为 0，就可以结束了。

## 一条任务卡住了，先看哪个时间？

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

这些数字是项目配置和代码里的取值。扫描一轮结束后会等 30 秒，所以 120 秒到期只代表可以补投。真正发送还要等调度器扫到它。连续发送失败时，四次重试分别至少等待 30、60、120、300 秒。第五次仍失败，页面会给出重新切分或重试入库的入口。

执行租约也有代价。现在解析完成后会续租，向量化每提交一批也会续租。如果单次解析本身就超过五分钟，旧线程可能还在运行，新线程已经接手。旧代次的写入会被拒绝，但两次解析消耗的 CPU 不会退回来。

## 第 17 条切片，究竟算了几次？

最后回到模型调用。为了让重试的成本看得见，我在[集成测试](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/bootstrap/src/test/java/org/puregxl/ragent/bootstrap/knowledge/KnowledgeChunkPgsqlIntegrationTest.java#L356-L387)里准备了 17 条切片，每批最多 16 条。测试替身在处理最后一条时故意返回一个维度错误的向量。

第一批的 16 条向量已经和进度 `embedded = 16` 一起提交。第二批校验失败后，页面显示入库失败，正式切片仍然是 0 条。用户点重试，后台从第 17 条继续。这次返回的向量维度正确，17 条切片一起发布。

测试最后统计的是调用次数。

| 发给模型的内容 | 首次入库 | 手动重试 |
| --- | --- | --- |
| 第 1 到 16 条 | 1 次 | 0 次 |
| 第 17 条 | 1 次，结果无效 | 1 次，成功 |

如果模型已经返回，进程却在[保存向量和进度](https://github.com/gaoxiaolei-s59/RagentV2/blob/91272c33f09785f424ba1b85a84448f1f2e227c9/rag/src/main/java/org/puregxl/ragent/rag/knowledge/service/impl/ChunkEmbeddingWorker.java#L38-L66)前退出，这一批仍可能再算一次。数据库能拒绝旧消费者覆盖新结果，没法撤销已经发出去的模型请求。要估算故障时可能多付多少推理费用，就得看批次大小和最后一个已提交的检查点。

这次选型留给我的问题很具体。下次再给一个慢接口加消息队列，我会先把 MQ 关掉，点一下提交。如果产品希望用户拿到一张稍后还能查询的回执，我就得先说清楚，这张回执存在哪里，进程重启后谁会把它找出来。
