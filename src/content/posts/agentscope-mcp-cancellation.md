---
title: "AgentScope Java 的 MCP 客户端，取消后怎么又发了一次 POST？"
published: 2026-12-25
description: "给 AgentScope Java 做无状态 MCP 客户端时，测试服务器收到了 POST、DELETE、POST。用 CountDownLatch 复现这次竞态，再沿着 Reactor 的订阅看请求是怎么漏出去的。"
tags: [Java, MCP, AgentScope, Reactor, 并发编程]
category: 工程实践
draft: false
lang: zh-CN
---

给 AgentScope Java 补测试时，有条断言在两个用例里都挂了。

```text
expected: <[POST, DELETE]> but was: <[POST, DELETE, POST]>
```

第一个用例取消了 `Future`，第二个直接关掉客户端。两次测试里，服务端都已经收到删除会话的请求，紧接着客户端又来查第二页工具。

当时如果只看调用方的 Future，两个用例都能过。取消成功了，关掉客户端以后等待中的调用也确实抛了异常。**最后那个 POST 是把断言写到 HTTP 服务端以后才看见的。**

## 第二页是怎么来的

[AgentScope Java #4915](https://github.com/agentscope-ai/agentscope-java/issues/4915) 里有一项需求，给允许直接查询和调用工具的 Streamable HTTP 服务提供一个无状态客户端。我在 [PR #5050](https://github.com/agentscope-ai/agentscope-java/pull/5050) 里加了一个开关。

```java
try (var client = McpClientBuilder.create("inventory")
        .streamableHttpTransport("http://localhost:8080/mcp")
        .stateless(true)
        .buildSync()) {
    var tools = client.listTools().block();
}
```

这段代码只适用于服务端明确允许跳过握手的情况。按 [MCP 2025-06-18 的生命周期约定](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle)，客户端和服务端要先协商版本和能力。即使服务端不分配会话 ID，也不能据此推断可以省掉握手。默认模式依旧走原来的初始化流程。

这里的 `listTools()` 看起来只调了一次。把测试服务器返回的第一页简化一下，就能看到下一次请求从哪儿来。

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "tools": [{"name": "echo", "inputSchema": {"type": "object"}}],
    "nextCursor": "next"
  }
}
```

只要有非空的 `nextCursor`，[分页代码](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapper.java#L151-L178) 就会拿它继续发 `tools/list`，遇到重复游标则报错退出。同一次查询的各页共用一个临时的 `McpClientSession`，由它把 JSON-RPC 响应交给对应的请求。查询结束就关掉它，下一次调用另建。

还有个有点别扭的细节。客户端选择了无状态模式，服务端仍然可能在第一条响应里带上 `Mcp-Session-Id`。既然对方给这次操作分配了资源，我就得在结束时尝试发 DELETE。开头的测试专门让服务端这么做。

## 把第二页卡在发出去之前

我想复现的时间点很窄。第一页已经回来了，第二页的请求头还没填完，这时调用方点了取消。

刚好客户端允许用户通过 `httpRequestCustomizer` 补请求头。实际项目里可能要在这里取凭证，测试里放两个 `CountDownLatch` 就够了。一个通知测试线程「我已经进来了」，另一个等测试线程放行。

```java
// 节选，省略等待超时和中断处理
if ("POST".equals(method) && body.contains("next")) {
    preparing.countDown();
    resume.await();
}
```

测试线程等到 `preparing`，再调 `pending.cancel(true)`。服务端收到 DELETE 后先发响应头，让响应体一直开着。确认 DELETE 已经到了，再放行第二页。

![取消和第二页请求的时序。旧实现中 DELETE 尚未结束，第二页回调返回后仍可发出 POST。修复后在清理入口停止转交请求。](/tech/agentscope-mcp/cancel.svg)

为什么要拖住 DELETE？如果它回得足够快，SDK 顺手就把旧订阅清掉了，第二页没有机会发出去。那样即使代码有问题，这条测试也经常是绿的。

我翻了项目当时用的 MCP Java SDK 2.2.1。在 `DefaultMcpTransportSession.closeGracefully()` 里，清理顺序可以简写成这样。

```java
// 示意，省略出错时也会执行的 dispose
return Mono.from(onClose.apply(sessionId.get()))
        .then(Mono.fromRunnable(openConnections::dispose));
```

`onClose` 在这个例子里要等 DELETE。它没结束，SDK 管理的 POST 订阅就还可能活着。此时请求头回调一返回，SDK 仍能拿到第二页的 `HttpRequest.Builder`。

这就解释了最初看起来矛盾的两个结果。调用方的 `Future` 已经取消，SDK 里准备请求的订阅还在等数据。

## 让清理先通知还在准备的请求

我能控制的最后一个位置，是把请求构造器交还给 SDK 之前。[改动](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/McpClientBuilder.java#L1041-L1092) 集中在异步请求回调里，下面保留和时序相关的几行。

```java
// 每个 transport 各有一个 stopping，prepared 是尚未交给 SDK 的请求
if (!"DELETE".equals(method)) {
    return prepared.takeUntilOther(stopping.asMono());
}

stopping.tryEmitEmpty();
return prepared.flatMap(this::delete)
        .timeout(deleteTimeout)
        // 省略清理失败时的日志和恢复逻辑
        .then(Mono.empty());
```

执行到 DELETE 分支，先让 `stopping` 完成。还在等回调的那条链随之结束，回调哪怕晚一点才返回，也交不出第二页的构造器了。DELETE 由这段代码自己发送，最后返回空结果，避免 SDK 再发一次。

上面的片段省掉了开头一个分支。SDK 2.2.1 收到首个 POST 响应后，即使没拿到会话 ID，也可能尝试另开 GET 监听事件。这个模式下我直接在回调入口拦掉独立的 GET。POST 自己返回的 `text/event-stream` 还得照常读，工具结果可能就在里面。

`stopping` 必须跟着这次操作走。如果把它放到共享客户端上，Alice 关掉自己的查询，Bob 正在准备的请求也会被截掉。

这个改动也有明确的边界。已经交给 HTTP 客户端的请求，服务端可能早就开始处理了。假如工具做的是扣库存，不能因为本地收到了取消信号就放心重试。

[完整测试](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L269-L322) 还有后半段。取消以后，再订阅一次刚才那个 `discovery`，服务端应该累计看到两组 `POST, DELETE`。少了最后这一段，直接把整个客户端关死也能通过前面的断言。

## 谁能取消一批共享的请求

上面的例子只有一个调用方。换成两个 Agent 同时注册工具，A 已经在等第二页，B 也来查同一份列表。A 这时退出，刚才那个 `stopping` 能发吗？

还不能。B 也在等这页。

这里我只合并时间上有重叠的 `tools/list`。查询完成就把它从表里摘掉，下一次重新查。`tools/call` 则每次都执行，毕竟两次参数相同的下单请求也可能真要下两单。

谁能共享也得约束。两个用户连着同一个地址，能看到的工具可能完全不同。我用了 `IdentityHashMap`，只有拿到同一个 `McpTransportContext` 实例的订阅者才有机会共用查询。配置了 HTTP 自定义回调却没传上下文时，回调可能临时取到不同凭证，干脆各查各的。

[这段实现](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapper.java#L85-L149) 里我最在意的是 `waiters++` 放在哪。下面这个[回归测试](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L556-L572) 可以把问题压缩到一行回调里。

```java
var first = client.listTools().toFuture();
// 测试服务器已收到第一条请求，先不返回
var second = client.listTools()
        .doOnSubscribe(ignored -> first.cancel(true))
        .toFuture();
```

假设 B 先从表里取到了查询对象，准备等订阅回调执行完再给自己计数。回调里 A 刚好取消，等待人数从 1 变成 0，A 就会把 B 刚拿到的查询删掉并取消。

把 `int` 换成 `AtomicInteger` 也挡不住这件事。上面的顺序在一个线程里就能发生，计数器每次读写都可以完全正确。

最后的做法是让「从表里找到这次查询」和「算上我这一份」在同一把锁里完成，先计数，再让下游有机会执行 `onSubscribe`。退出时也在锁里判断人数，最后一人离开才尝试 `remove(key, this)`。这里多传一个 `this`，能防止旧查询的收尾回调把同一个 key 下刚建好的新查询删了。发取消信号放在锁外，因为它可能同步触发更多回调。

## 一次清理里，反而有一段不能跟着取消

再看一眼 SDK 那个 `.then(...dispose)`。如果 DELETE 一直不结束，给整个 `closeGracefully()` 套个 `timeout` 行不行？

这个写法能让调用方按时返回，却可能让服务端一直看见一条开着的 SSE 流。超时操作符会取消上游订阅。这个版本的 SDK 在正常结束和出错时都释放连接，取消却不会走到后面的 `then`。

实现里有两层超时。比如请求超时设为 10 秒，清理最多等 2 秒，其中 DELETE 最多用 1 秒。这个 1 秒从准备 DELETE 请求就开始算，包含取凭证的回调和读取响应体。内层超时后取消 HTTP 交换、记录警告，让 SDK 有机会继续执行释放逻辑。

外层[关闭 transport 的代码](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapper.java#L221-L242) 里还留了一个看起来有点奇怪的 `cache()`。

```java
Mono<Void> close = Mono.defer(transport::closeGracefully);
if (transport instanceof HttpClientStreamableHttpTransport) {
    close = close.cache();
}
```

`Mono<Void>` 能缓存什么？这里用到的是 [Reactor 对 cache() 的约定](https://projectreactor.io/docs/core/release/api/reactor/core/publisher/Mono.html#cache%28%29)。第一次订阅启动后，下游离开不会把源订阅一起取消。外层停止等待，里面那段有时限的 HTTP 清理还能收尾。没有内层时限，我不敢直接这么写。

还有一个容易漏的地方。[Mono.usingWhen](https://projectreactor.io/docs/core/release/api/reactor/core/publisher/Mono.html#usingWhen%28org.reactivestreams.Publisher,java.util.function.Function,java.util.function.Function%29) 会等清理结束再把结果交给下游。工具已经执行成功，清理如果报错，调用者可能只收到清理异常。回到扣库存的例子，这个异常足以让上层误判是否应该重试。所以这里只处理清理链上的异常，工具原来的返回值或错误都保留。

[对应测试](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L358-L386) 让服务端通过 SSE 发回 `echo`，保持流打开，再把 DELETE 卡在请求头回调里。最终要同时看到三个现象，调用方拿到 `echo`，服务端只收到最初那次 POST，而且服务端确认那条流已经断开。

## 12 次调用，为什么要数端口

[第一次 Review](https://github.com/agentscope-ai/agentscope-java/pull/5050#pullrequestreview-6490278154) 里，维护者还指出一个和取消无关的问题。我的初版给每次操作建了独立的 transport，连带着把 JDK 的 `HttpClient` 也重建了一遍。顺着 SDK 的 `build()` 往里看，里面有这么一行。

```java
HttpClient httpClient = this.clientBuilder.connectTimeout(this.connectTimeout).build();
```

这就麻烦了。哪怕连续两次访问同一个地址，第二次也用不上第一次留在池里的连接。JDK 17 上旧客户端相关资源的回收还要受 GC 时机影响。

在 2.2.1 里，这个入口接收的是 Builder。我给每个无状态客户端建一个 JDK `HttpClient`，用一个很窄的 [SharedHttpClientBuilder](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/SharedHttpClientBuilder.java#L34-L54) 适配它。每次 `build()` 返回一个新的委托对象，实际请求都交给同一个底层客户端。连接池跟着客户端走，分页游标、身份上下文和停止信号跟着单次操作走。

代价是这段适配依赖 SDK 当前调用 Builder 的方式。连接超时必须和已经建好的客户端一致，其他重新配置会直接报错。以后升级 SDK，我会先看这里，再跑一遍[连接复用测试](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L166-L178)。

测试连续执行 12 次 `echo`，每次都让服务器分配会话 ID。算上 12 次 DELETE，服务端应该收到 24 个请求。除了数请求，我还记录了 `exchange.getRemoteAddress().getPort()`。

```java
assertEquals(12, deletedSessions.size());
assertEquals(24, httpMethods.size());
assertTrue(new HashSet<>(ports).size() < 12, ports::toString);
```

为什么不要求端口数等于 1？连接池可以开多条连接。这里要抓的是「每次 POST 都建一个新客户端」或者「每次 DELETE 都建一个新客户端」这样的退化。在这个本机串行测试里，任意一边退化，通常就会看到至少 12 个不同的源端口。即使配置回调只执行了一次，也不能证明底层的 `build()` 只建了一个连接池。

## 跑一下开头那条测试

在 [这次提交](https://github.com/gaoxiaolei-s59/agentscope-java/commit/34741619a46abd7737a7de7995e30ac91c97cd9d) 的仓库根目录，用 JDK 17 和 Maven 就能跑。测试自己在本机启动 HTTP 服务，不需要模型密钥。

```bash
mvn -T1C -pl agentscope-core -am test \
  -Dsurefire.failIfNoSpecifiedTests=false \
  '-Dtest=StatelessMcpClientWrapperTest#stoppingDiscoveryDuringPagePreparationPreventsPostAfterDelete'
```

我在一份干净的代码副本里跑了两遍。保留原代码，两个用例都过了。接着只把 `prepared.takeUntilOther(stopping.asMono())` 换成 `prepared`，保留服务端对 DELETE 的延迟，两个用例都在第 313 行失败了。多出来的正好就是开头那个 POST。

这次改完后，我又把一个测试回调写得更麻烦了一点，收到线程中断仍然等到放行才返回。在 JDK 17 和 21 上，取消查询和关闭客户端各跑了三轮。12 次里，服务端最后收到的都是 DELETE。

写取消测试时，我现在会多等一步。`pending.cancel(true)` 返回以后，先放行那个还没干完活的线程，再去翻服务端的请求记录。
