---
title: "Kafka、RabbitMQ、NATS 和 SQS，消息队列该怎么选？"
published: 2026-12-08
description: "从包裹扫描、面单打印和设备查询三个需求出发，比较四种消息系统怎样处理重放、顺序、确认和积压，以及怎样验证一次选型。"
tags: [消息队列, Kafka, RabbitMQ, NATS, SQS, 系统设计]
category: 工程实践
draft: false
lang: zh-CN
---

> 本文参考 [Backend Bytes 的消息队列对比文章](https://backendbytes.com/articles/message-queue-comparison/)，结合物流分拣场景和各产品的官方文档整理。

分拣中心在周一早上收到三个工单。数据组发现上周的到站时长算错了，想把七天的扫码记录重算一遍。打包台报了一次超时，想知道刚才那张面单究竟打出来没有。调度员只想问一句：“三号传送带现在能接货吗？”

把这三条请求都塞进叫作 `warehouse` 的队列很容易。难的是回答：一条消息被处理以后，谁还有权再读它？如果处理成功、回执却丢了，再做一次会发生什么？如果消费者明天才上线，今天的消息还值得处理吗？这三个答案，比“我们每秒有多少条消息”更能缩小选型范围。

## 先定下来，消息处理完以后该去哪儿

把工单改写成三条消息，它们的寿命就清楚了。

| 业务消息 | 系统要兑现的承诺 | 优先考察 |
| --- | --- | --- |
| `ParcelScanned`，包裹刚到杭州站 | 客服与统计各读一份，下周修算法还能从历史重算 | Kafka；已有 NATS 基础设施时也可评估 JetStream |
| `PrintLabel`，请为包裹生成面单 | 一组工人中有一个完成即可，失败要能再领，重复打印要能识别 | RabbitMQ 工作队列；AWS 上可选 SQS |
| `GetBeltStatus`，查询三号传送带 | 在调度员愿意等待的时间内答复，过期的查询可以丢弃 | 已使用 NATS 的系统可选 Core NATS 请求应答 |

还有一个经常被写漏的条件：**两个订阅方是否各自都要收到消息？** 客服系统和时效统计都需要一条到站事实。如果让它们竞争同一个工作队列，客服拿到的那条恰好就从统计的输入里消失了。反过来，如果八台打印机各订阅一份打印命令，一件包裹可能吐出八张面单。先画出谁该看见哪一条，再讨论队列数量。

## Kafka：写过的扫描记录，可以从哪里重新读？

设想同一个 Kafka 分区里有三个连续位置。位置 148 是包裹 P17 入站，149 是 P23 入站，150 是 P17 出站。客服消费组已成功处理到 150，提交的下一读取位置是 151。统计消费组停在 149，两边可以独立前进。客服提交进度并不会删掉 148 到 150，能否重读取决于主题的保留策略和这些记录是否仍在日志里。[Apache Kafka · 日志、消费位置与投递语义](https://kafka.apache.org/41/design/design/)

**重算报表时，新建一个消费组。** 让它从仍保留的目标时间点开始读，把新结果写入一张独立的统计表。等新组追上实时流量，对照站点、日期和包裹数，再切换报表的数据源。这样客服组照常工作，重算过程也不会把“已到站”通知再发给顾客。若业务承诺可重算七天，就要按峰值检查七天的数据是否真的放得下。按容量提前淘汰的日志无法靠重置 offset 找回，启用日志压缩的主题也可能只保留某个键较新的值。[Kafka · 日志保留与压缩](https://kafka.apache.org/41/design/design/#log_compaction)

**只有明确了排序范围，“有序”才有用。** 一件包裹的扫描用包裹号作键，在键到分区的映射稳定时，该包裹的记录进入同一个分区。同一消费组想保住完成顺序，还要避免把同分区的相邻事件交给线程池任意先后落库。如果扫描枪离线，下午才把早上的入站事件补传，日志的追加顺序也无法替你恢复真实发生顺序。有设备序号或业务版本时，把它和事件时间一并保存，才能解释一条迟到的扫描。

进度提交也有一个容易漏掉的边界。假设 148 成功，149 失败，150 先完成了。如果直接提交 151，进程重启后会从 151 接着读，149 就失去了自动重试的机会。并行消费需要按分区记录**连续完成到哪里**。消费组重新分配分区时，还要停止为已移交的分区提交进度，并能承受未提交记录的再次投递。Kafka 的幂等生产者能抑制特定生产重试造成的重复追加；Kafka 事务还能把消费进度和输出到 Kafka 的记录一起提交。写外部数据库、调用快递公司的接口，各自还有自己的提交边界。[Kafka · 消息投递语义](https://kafka.apache.org/41/design/design/#semantics)

## RabbitMQ：上海仓的任务，谁来领？

面单打印有两个要求。上海仓不能领走成都仓的任务，同仓的多台工作进程又要能分摊忙闲。可以让发布者把命令发到一个 topic exchange，用路由键描述目的地，例如 `label.shanghai.normal`。上海队列绑定 `label.shanghai.*`，成都队列绑定 `label.chengdu.*`。上海的三个工作进程共同消费上海队列，每次投递交给其中一个。若运营团队需要观察两地的打印请求，可以单独建观察队列，绑定 `label.*.*`，避免从工人手里抢走任务。[RabbitMQ · Exchanges 与绑定规则](https://www.rabbitmq.com/docs/exchanges)

面单偶尔没出来时，“发送成功”不够定位。一次发送经过三个可以分别验证的环节：

| 信号 | 能说明什么 | 还要查什么 |
| --- | --- | --- |
| 发布端收到 publisher confirm | Broker 已按目标队列类型的确认规则处理这次发布 | 路由键是否匹配到预期队列 |
| 使用 `mandatory`，收到了 `basic.return` | 这次发布没有路由到任何合适队列，被退回给发布端 | exchange、路由键和 binding 是否一致 |
| 工作进程发出 consumer ack | 工作进程声明这一投递已处理，可以从队列移除 | ack 之前，任务结果是否已经可靠保存 |

例如，程序把上海误拼为 `shangahi`。在上面只配置两条仓库绑定、没有观察队列或备用 exchange 的情况下，消息无法投递到任何队列，发布方仍可能收到 confirm。要求不可路由的消息可见时，需要启用 `mandatory` 并处理退回通知。即使存在观察队列，一次成功路由也不能证明上海工作队列拿到了任务，可以用带测试标识的当班首单核对完整路径。[RabbitMQ · 发布确认与消费者确认](https://www.rabbitmq.com/docs/confirms)

打印高峰时还要调预取量。一个进程只有四个并行打印槽，若提前领走几百条尚未确认的命令，这些工作就暂时压在它手里，空闲进程也分不到。先让 prefetch 接近实际并发能力，分别观察待投递数量、已投递未确认数量和每分钟完成量，再调大测试。需要多副本保存关键任务时可评估 quorum queue。若核心需求后来变成从上周重新读历史，RabbitMQ 也有保留日志的 Streams；普通工作队列在 ack 后不会因此获得回放能力。[RabbitMQ · 预取](https://www.rabbitmq.com/docs/consumer-prefetch) · [Quorum queues](https://www.rabbitmq.com/docs/quorum-queues) · [Streams](https://www.rabbitmq.com/docs/streams)

## NATS：设备状态和交接记录，可以用两种方式传

“传送带现在是否空闲”是有保质期的问题。调度服务可以向表示设备的 subject 发请求，附上临时回复地址，并给本次调用设置截止时间。设备离线时，调度员需要能区分无响应者、等待超时和明确返回“忙”。把早上八点的查询积到晚上再回答，对早上的调度没有帮助。Core NATS 的普通订阅用于实时接收，订阅方离线期间的发布不会为它保留。[NATS · Core NATS](https://docs.nats.io/nats-concepts/core-nats) · [请求应答](https://docs.nats.io/nats-concepts/core-nats/reqreply)

有两台服务都能回答时，还要选对订阅方式。普通订阅者各自收到匹配的发布；把两个工作进程加入**同一个 queue group**，才会由组内一个成员接收每条发给该组的消息。请求方因超时重试时，前一个响应者可能已经做完了工作，只是回复没赶上。查询状态通常可以接受这种重试；“启动传送带”这类有副作用的命令，则需要设备端认识同一个命令 ID。[NATS · Queue groups](https://docs.nats.io/nats-concepts/core-nats/queue)

交接记录的要求恰好不同。夜班统计要补读停机的两小时，就让 JetStream 的 stream 捕获交接事件 subjects，配置存储、副本和保留期限，再给统计服务创建可恢复进度的 durable consumer。发布方通过 JetStream 发布并等待存储确认，消费者则在统计结果落库后确认处理。发布和消费的两次确认回答的是两个不同的问题。[NATS · JetStream](https://docs.nats.io/nats-concepts/jetstream) · [Streams 与保留策略](https://docs.nats.io/nats-concepts/jetstream/streams)

如果需要多个独立读者在一周内回放历史，要选择与此相符的保留策略，并给字节数、条数上限留余量。`WorkQueuePolicy` 用于工作队列，成功确认会移除消息。即使建了 durable consumer，也无法读回已被保留策略淘汰的数据。处理变慢时，确认期限 `AckWait` 也要与可接受的处理时长相符：原工作进程仍在写数据库，确认却已过期，另一进程就可能收到重投。设定 `MaxDeliver` 后，到达上限会产生通知，消息仍受底层 stream 的保留策略约束。要做死信处理，可以由订阅这个通知的服务记下 stream 序号，取回消息送去隔离。[NATS · 确认与重投](https://docs.nats.io/learn/jetstream/acknowledgment)

## SQS：托管了队列，谁来管正在执行的任务？

如果整个履约系统已在 AWS 上，面单渲染又只是后台任务，SQS 可以省去维护 Broker 集群的工作。Standard 队列允许重复投递，顺序尽力而为。工作进程领取消息后进入**可见性超时**窗口；成功处理后，用这次领取得到的 receipt handle 删除消息。若进程中途退出，消息在窗口到期后可以再次被领取。[Amazon SQS · Standard 的投递语义](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues-at-least-once-delivery.html) · [可见性超时](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html)

假设面单通常 8 秒渲染完，偶尔要等大附件 70 秒，而队列的可见性窗口只有 30 秒。到了第 31 秒，原工作进程可能还在干活，另一个已经领到了同一条。可以为长任务按进度延长可见性，并让每次重试使用稳定的任务 ID。窗口一味拉长也有代价：进程如果第 2 秒就崩了，下一台要等更久才能接手。决定窗口大小时，把正常任务耗时的高分位数和故障恢复时间放在一起看。

如果同一件包裹的“打正常面单”和“撤销旧面单”必须按序处理，FIFO 队列可以用包裹号作为 `MessageGroupId`。同一组按序交付，不同包裹可以并行。若一个批次包含同组多条消息，应用仍需保持组内处理次序。发送方重试时，FIFO 的去重 ID 有五分钟去重窗口；它不保证打印动作只发生一次。如果把整个上海仓都用作一个组，一件难处理的包裹还会拖住同仓的后续任务。[SQS · FIFO 投递与批次](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-queues-understanding-logic.html) · [发送去重](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-queues-exactly-once-processing.html)

一条面单因为缺少地址字段，试十次也不会成功。可以通过 redrive policy 在达到规定的接收次数后转到死信队列，保留原任务 ID、输入和可追查的失败原因。修复数据后，从少量任务开始重新驱动。如果业务要求严格的组内因果顺序，把失败项移走、放行后续消息会改变执行序列，需要先决定该暂停整组，还是允许补偿。[SQS · 死信队列及顺序权衡](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html)

## 把同一条消息投两次，看看业务结果

09:00:00，一个工作进程领取编号为 `scan-81` 的到站事件。09:00:02，它把杭州站到货数加一，数据库提交成功。09:00:03，它在向消息系统确认之前断电。接手的工作进程只知道这条消息还要处理。它怎么判断刚才的加一究竟成功了没有？

一种办法是给事件分配稳定 ID，将“已经应用该事件”和“修改统计值”放进同一个数据库事务。下面的实验只用 Python 标准库。把同一条扫描连投两次，再投一条确实不同的扫描，杭州站的计数应该停在 2。

```python
import sqlite3

db = sqlite3.connect(":memory:")
db.executescript("""
    CREATE TABLE applied (event_id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE arrivals (site TEXT PRIMARY KEY NOT NULL, total INTEGER NOT NULL);
""")

def record_arrival(event_id, site):
    with db:
        inserted = db.execute(
            "INSERT INTO applied VALUES (?) ON CONFLICT(event_id) DO NOTHING",
            (event_id,),
        )
        if inserted.rowcount == 1:
            db.execute("""
                INSERT INTO arrivals VALUES (?, 1)
                ON CONFLICT(site) DO UPDATE SET total = total + 1
            """, (site,))

record_arrival("scan-81", "杭州")
record_arrival("scan-81", "杭州")  # 前一次已提交，但确认丢失
record_arrival("scan-82", "杭州")
assert db.execute("SELECT total FROM arrivals WHERE site = '杭州'").fetchone() == (2,)
```

内存数据库方便重复做实验。上线时用持久存储，确认动作放在事务提交之后，并让每个独立的业务订阅者拥有自己的去重范围。删除去重记录的时间也要覆盖重试、死信重新投递和人工回放的窗口，否则一个月前的任务可能被当成新任务。[Python · sqlite3 事务上下文](https://docs.python.org/3/library/sqlite3.html#how-to-use-the-connection-context-manager)

把场景换成调用承运商创建运单，事情就不一样了。承运商已经创建运单，本地进程却没来得及保存回执，数据库事务也撤不掉对方的操作。若承运商支持幂等键，每次重试都用同一个业务任务 ID，并用它查询原运单。如果设备或承运商既不支持幂等键，也不能查询执行记录，连接超时后就有**结果未知**这一种状态。把它交给对账或人工核实，比在日志里写一句“将自动重试”更能避免二次出单。

发送端也有自己的故障窗口。包裹已经在业务库登记入站，进程却可能在发布事件前退出。可在登记事务里同时写入一条待发送记录，让转发器负责发布并保存进度，这就是事务发件箱（transactional outbox）。若转发器发布成功、更新进度前退出，还会再发一次；前面示例中的稳定事件 ID 正好处理这次重试。[AWS · Transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)

## 积压 48 万条，还有多久恢复？

设分拣线每秒产生 1,000 次扫描，消费者停了 8 分钟，积压约 **480,000 条**。恢复后每秒成功处理 1,400 条，新扫描仍按每秒 1,000 条到达。每秒真正消掉的旧账只有 400 条，追平时间便是 **480,000 ÷ 400 = 1,200 秒，约 20 分钟**。如果处理速率降回 1,000 条，只能跟上新增，早上那批积压不会减少。这里的处理量要用业务成功提交数；同一条失败消息反复被取出，能让投递曲线很好看。

| 现场观察 | 还应对照哪项数据 |
| --- | --- |
| Kafka 消费组开始落后 | 分分区看末端与已提交位置的距离。客户端拉取了多少、数据库提交了多少，可能差一个大批次 |
| RabbitMQ 待领取数不高，工单却长时间没完成 | 同时看 ready、unacked 和每分钟确认数。大量工作可能已被预取到少数消费者手中 |
| JetStream 开始重投 | 比较待交付、待确认、重投数，以及消费者处理耗时是否持续超过确认期限 |
| SQS 队列深度回落，但仍有超时工单 | 一起看可见消息、处理中消息和死信数量。CloudWatch 给的是近似指标，再用任务 ID 查询最早未完成的业务记录 |

也要给业务方一个他们能核查的指标。比如客服最在意“扫码后多久能在轨迹页看见”，就用轨迹落库时间减去可信的扫描时间，按站点看高分位数。如果设备经常离线，额外记一份服务端接入时间，把设备补传的延迟和后端处理的延迟分开。一次平稳的全集平均值，很容易把一个区域长期落后的问题盖过去。[Kafka · 监控](https://kafka.apache.org/42/operations/monitoring/) · [RabbitMQ · 监控](https://www.rabbitmq.com/docs/monitoring) · [SQS · CloudWatch 指标](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-available-cloudwatch-metrics.html)

## 选型会上，先把验证条件写出来

让候选系统使用相同的消息大小、持久化和副本要求，以相同的成功标志结束计时。一次从客户端放入内存缓冲区就返回，另一次等多副本接受并且消费结果落库，测出来的两个“每秒条数”无法回答同一个问题。成本也按同一业务量核算：托管队列要算每次发送、接收、删除和重试，自建集群要把副本存储、峰值余量、升级和当班时间放进预算。[SQS · 请求与计费说明](https://aws.amazon.com/sqs/pricing/)

用一小批有编号的包裹做三场演练，比只截一张吞吐量曲线更有说服力：

1. **停掉一个正在处理的消费者。** 选在业务提交后、消息确认前停止它，让其他进程接手。查同一事件 ID 的投递次数、数据库变更和设备回执，分别记录。可接受的结果是收到两次、只入账一次。
2. **让一个仓的输入突然集中。** 保持总速率相同，把大部分包裹改到同一热门仓。看 Kafka 分区键、FIFO 消息组或某一条 RabbitMQ 队列是否成了瓶颈，以及其他仓的正常工作有没有被拖慢。
3. **演练修数据与迁移。** 故意交给系统一条缺字段的任务，确认它最终去了哪里、谁能发现、修好后如何恢复。若要更换中间件，让新消费者先写隔离的轨迹表，用相同事件 ID 核对缺号、重复和每件包裹的最终状态，再挑一个仓切换。回放期间把真实打印和短信出口隔离，避免测试触发客户动作。

选型有时还能省掉一个新系统。已有 Kafka 的团队，如果需要多个工作进程分担同一分区里的独立任务，可以评估 Kafka 4.2 已支持生产使用的 **share groups**。它支持按记录确认，取舍是同一分区的工作可以并行完成。已有 RabbitMQ 的团队想重读历史，也可以先测 Streams 的保留和消费模型。两种扩展都值得用前面的业务条件验证。[Kafka 4.2 · Share groups 发布说明](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/) · [RabbitMQ · Streams](https://www.rabbitmq.com/docs/streams)

如果这些方案都卡在一个明确的约束上，再扩大候选范围。跨境物流平台若要按租户或 namespace 指定复制区域，可以用 Pulsar 测一次跨区后多久可读、原区域中断时还缺哪些事件。已有 Kafka 客户端、想评估 Redpanda 的团队，则可以拿真实用到的事务、消费组和客户端版本先做兼容验证，再比较相同持久化条件下的尾延迟。决定是否迁移的是这些测量结果。[Pulsar · 跨区域复制](https://pulsar.apache.org/docs/4.0.x/administration-geo/) · [Redpanda · Kafka 客户端兼容性](https://docs.redpanda.com/streaming/current/develop/kafka-clients/)

回到周一的三个工单。到站扫描要留下能重建的历史，面单命令要有明确的领取人和可查询的执行结果，传送带查询则要能及时放弃过期的等待。这是三种不同的承诺。团队可以用一个平台兑现其中几种，也可以分工，但每项承诺都应该有一次能当场跑给同事看的故障演练。
