---
title: "给 AgentScope Java 实现无状态 MCP 客户端：从工具发现到连接复用"
published: 2026-12-25
description: "复盘 AgentScope Java PR #5050。两个 Toolkit 同时注册，服务端只查一次工具。调用同一个工具两次，却要执行两次。沿着四条真实请求看握手、租户隔离、并发取消和 HTTP 连接复用。"
tags: [Java, MCP, AgentScope, Reactor, 并发编程]
category: 工程实践
draft: false
lang: zh-CN
---

我在本机起了一个只提供 `echo` 工具的 HTTP 服务，给它接了两个 AgentScope 的 `Toolkit`。两个 Toolkit 共用一个 MCP 客户端，同时注册工具，注册完各调一次 `echo`。最后我绕过 Toolkit，直接让客户端再查一遍工具列表。

服务端记下了四条请求。下面按收到的顺序，把 HTTP 方法、JSON-RPC 方法和客户端源端口排在一起。

```text
POST   tools/list   62468
POST   tools/call   62468
POST   tools/call   62468
POST   tools/list   62468
```

我给 [AgentScope Java 提的 PR #5050](https://github.com/agentscope-ai/agentscope-java/pull/5050)，要做的事基本都能从这四行里看出来。

两个 Toolkit 注册，只查了一次工具。两次调用的工具名和参数完全一致，服务端执行了两回。最后再查列表，客户端没把第一次的结果拿来凑数。四次操作没有一次发过 `initialize`，倒是从头到尾用着同一条 TCP 连接。

最初写代码的时候，我只想到了前面几件事。最后这个端口号，是维护者第一次 Review 以后我才开始看的。

## 我接的是 #4915 里的第二项

[Issue #4915](https://github.com/agentscope-ai/agentscope-java/issues/4915) 把 Java 版和 Python 版 MCP 支持上的几处差异放在了一起。进度通知、STDIO 编码处理和返回内容转换都有各自的任务。我认领的第二项原来是 #4872，要给 Java 版补上类似 Python `is_stateful=False` 的用法，同时允许多个调用方共享一次工具发现。

比如在负载均衡器后面部署几个库存服务。查库存只需要凭证和 SKU，哪个实例都能处理。假如客户端先去实例 A 建立会话，下一次请求落到 B，B 又只在本机内存里找会话，这次查询就多了一个失败的理由。可以做会话亲和，也可以共享会话存储。还有些现成服务本来就允许直接发工具请求，接入它们时，客户端得能走这条路。

这里有个歧义，我在动手前[专门问了维护者](https://github.com/agentscope-ai/agentscope-java/issues/4915#issuecomment-7846742684)。所谓无状态，究竟是每次都握一次手，用完就关，还是连握手也省掉？

[维护者确认了后者](https://github.com/agentscope-ai/agentscope-java/issues/4915#issuecomment-7862789297)。对明确允许直调的旧版 Streamable HTTP 端点，线上不发 `initialize` 和 `notifications/initialized`。这也划出了功能边界。按 [MCP 2025-06-18 的生命周期约定](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle)，初始化要先协商协议版本和双方能力。**光凭服务端没有返回会话 ID，推不出它允许跳过握手。**

如果后端本来就依赖 A 上的会话，打开客户端开关也解决不了路由问题。这个 PR 只处理已经支持直调的服务。新协议的适配由 [#4559](https://github.com/agentscope-ai/agentscope-java/pull/4559) 单独处理。

## 从注册到执行，AgentScope 走了哪几步

以这次提交的 API 为准。假设本地服务在 `/mcp` 暴露了一个不需要参数的 `echo` 工具，先写一个不接大模型的例子。

```java
try (var client = McpClientBuilder.create("local")
        .streamableHttpTransport("http://127.0.0.1:8080/mcp")
        .stateless(true)
        .timeout(Duration.ofSeconds(10))
        .buildSync()) {
    var toolkit = new Toolkit();
    toolkit.registerMcpClient(client).block();

    var echo = toolkit.getTool("echo");
    var result = echo.callAsync(ToolCallParam.builder().build()).block();
    System.out.println(result.getOutput());
}
```

这里我手工选了 `echo`。换成 ReActAgent，注册出来的工具名、描述、参数结构可以交给模型。模型通过 Function Calling 给出想用的工具和参数，AgentScope 找到本地的工具对象，再由这个对象去请求 MCP 服务。模型不用知道请求该往哪个 URL 发，也不用处理服务端返回的分页游标。

看代码时可以从下面三个位置往里跟。

1. [McpClientManager.registerClient](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/McpClientManager.java#L333-L356) 先调用 `wrapper.initialize()`，再调用 `wrapper.listTools()`，按照启用和禁用名单过滤结果。
2. [createTool](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/McpClientManager.java#L413-L442) 把远端的 `inputSchema` 转成 AgentScope 的工具参数，创建 `McpTool`，保留远端原名。这样即使本地注册时给工具名加了前缀，发给服务器的名字也不会跟着变。
3. [McpTool.callAsync](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/McpTool.java#L290-L316) 合并预置参数和调用参数，按现有开关决定是否传递 `_meta`，调用 `clientWrapper.callTool(...)`，最后把响应转回 `ToolResultBlock`。

这几步大部分是框架原来就有的。我想让用户只多写一行 `.stateless(true)`，所以把分支放在 [McpClientBuilder](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/McpClientBuilder.java#L581-L656) 里。不开这个开关，继续构建原来的同步或异步客户端。打开后，`buildSync()` 和 `buildAsync()` 都创建同一个实现类 `StatelessMcpClientWrapper`。

[仓库里的完整示例](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-examples/documentation/src/main/java/io/agentscope/examples/documentation2/mcp/McpStreamableHttpExample.java#L78-L127) 用环境变量 `MCP_HTTP_STATELESS` 切换，默认关闭。STDIO、独立的 SSE 传输和需要服务端反过来向用户提问的 elicitation 都不走这条路径，配置冲突会在构建时被拒绝。

## 跳过了握手，为什么源码里还有 Session

刚接这个需求时，最省事的改法看起来是删掉注册流程里的 `initialize()`。我用本地服务试了一下，SDK 高层客户端在第一次列工具或调用工具时仍然会触发初始化。而且改注册流程，还会影响其他传输方式。

最后我保留了 `McpClientManager` 的调用顺序。无状态实现里的 [initialize()](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapper.java#L69-L82) 只检查客户端有没有关闭并更新本地标志，不做网络请求。直接用 wrapper 时也可以从 `listTools()` 或 `callTool()` 开始。

真正发请求的是 SDK 里的 `McpClientSession`。拿其中的 [callTool](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapper.java#L180-L194) 举例，核心代码只有几行。

```java
return execute(session ->
        session.sendRequest(
                McpSchema.METHOD_TOOLS_CALL,
                new McpSchema.CallToolRequest(toolName, arguments, meta),
                CALL_RESULT));
```

我需要 SDK 给 JSON-RPC 请求分配 ID、匹配响应、处理超时和反序列化。这些事情在一次操作里就会发生，哪怕服务端从来没给过我 `Mcp-Session-Id`。因此本地仍然有一个短命的 Session 对象。

![两个 Toolkit 同时注册共用一次查询，随后各自调用，最后再查一次。四个临时会话共享底层 HTTP 连接池。](/tech/agentscope-mcp/operations.svg)

图中一行代表一次操作。如果服务端改成分页，第一行就可能发好几次 POST。用完这一行的 `McpClientSession` 和 transport 就关掉它们，下一行另建。最右边的 JDK `HttpClient` 留给下一行继续用。

[execute 和 withSession](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapper.java#L196-L250) 里套了两层资源管理。内层 `Mono.using` 负责同步关闭 Session，清理等待响应的请求。外层 `Mono.usingWhen` 负责异步关闭 transport，处理可能还开着的 HTTP 响应流。这里沿用了 MCP Java SDK 2.2.1，没有改 SDK 的代码。

## 两个 Toolkit 怎么少查了一次

为了保证开头两次注册确实重叠，我让测试服务器收到第一条请求后先别回包。等第二个 Toolkit 也订阅了，再把第一条响应放出来。下面是我给文章做的补充实验，借用了 PR 测试类里的本地服务器和闩锁。

```java
hold = true;
var first = a.registerMcpClient(client).toFuture();
assertTrue(started.await(5, TimeUnit.SECONDS));
var second = b.registerMcpClient(client).toFuture();
release.countDown();
first.get(5, TimeUnit.SECONDS);
second.get(5, TimeUnit.SECONDS);
```

如果改成 A 注册完再注册 B，服务器就会收到两次 `tools/list`。区别在于客户端只共享**还在进行的查询**。一次查询结束，wrapper 就把它从表里移走。Toolkit 已经注册好的工具仍然可以用，wrapper 不再持有一份跨操作复用的工具列表。

为什么不把所有请求都合并掉？假如 `echo` 换成扣库存，两条参数一样的请求也可能对应两笔订单。`tools/call` 每次都独立执行。开头第二、三行正好验证了这一点。

### 同一个 URL，可能有两份工具列表

假设 Alice 能看库存也能改库存，Bob 只有查询权限。按服务地址缓存工具列表，谁先完成注册，另一方就可能拿到谁的列表。即使服务端最终拒绝越权调用，模型看到的工具已经错了。

我把正在执行的查询放进一张 `IdentityHashMap<McpTransportContext, Discovery>`。客户端在**订阅时**读取 Reactor Context。两个上下文内容碰巧一样，也不猜它们是否代表同一套凭证。调用方要想共享，应明确复用同一个上下文实例。

```java
var alice = McpTransportContext.create(Map.of("tenant", "alice"));
var tools = client.listTools()
        .contextWrite(ctx -> ctx.put(McpTransportContext.KEY, alice));
```

这段代码只传上下文。要把租户信息带到 HTTP 上，还要在构建时配置 `httpRequestCustomizer`，由它从上下文读值并设置请求头。不同身份用不同实例，工具集合不一样时也要分开用 Toolkit。

还有个容易遗漏的默认值。没有显式上下文时，大家拿到的都是 `EMPTY`。如果请求头固定，大家可以共用一次发现。如果配置了 HTTP 自定义回调，回调可能在每次请求时临时取凭证，此时直接各查各的。[租户测试](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L474-L517) 把 Alice 的请求挂起，再换成 Bob 的身份发第二次，最后核对两人各自看到的工具名。

### A 取消了，B 还要结果

[并发测试](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L519-L554) 开了 10 个工作线程，每个线程订阅 10 次，再分别取消其中 9 次。服务端只应该收到 1 次查询，留下来的 10 个订阅者都得拿到结果。

`Discovery` 内部用 `cache()` 让多个订阅者等同一个结果，再用 `waiters` 记录还有多少人在等。单个订阅者退出不会取消其他人的查询。最后一人离开时，显式的取消信号会让正在进行的发现停下来。查询成功或失败时，先从表里移除当前对象，再把终止信号交给等待者，所以下游立即重试也能拿到一轮新查询。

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

## 注册失败后，谁有权关客户端

这里还得改一处原有代码。A 和 B 用同一个 wrapper 注册工具，A 取消了注册，`McpClientManager` 要撤销这次注册占用的名字和已经绑定的工具。原来的回滚逻辑在释放注册记录时还可能顺手关掉 wrapper。这样即便 `Discovery` 算对了人数，B 一样会失败。

所以我给基类 [McpClientWrapper](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/McpClientWrapper.java#L102-L112) 加了默认返回 `false` 的 `isStateless()`，只在新实现里返回 `true`。管理器[回滚时](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/McpClientManager.java#L479-L501) 多判断一次，保留原有客户端的清理行为。

```java
if (released.get() && !claim.wrapper.isStateless()) {
    // 原有的关闭逻辑
    claim.wrapper.close();
}
```

具体到使用方，注册失败后可以修正凭证，拿原来的客户端和名字再试。**显式关闭是另一回事。** A 注册成功以后执行 `removeMcpClient(name).block()` 或 `closeMcpClients()`，共享的 wrapper 就真的关了。B 手里虽然还拿着工具对象，再调用也会收到关闭错误。需要各自决定关闭时间的 Toolkit 应该分别创建客户端。

[close()](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapper.java#L256-L268) 在锁内标记关闭、清空发现表并释放对 transport 工厂的引用，锁外发出 `shutdown` 信号。正在执行的操作通过 `firstWithSignal` 感知关闭。提前组装好却还没订阅的 Mono，等订阅时也会检查关闭标志。

## 第一轮 Review，维护者问起了连接池

初版做到了每次操作新建 transport，结果连 JDK 的 `HttpClient` 也跟着重建了。走到清理分支还可能再建一个。[维护者指出](https://github.com/agentscope-ai/agentscope-java/pull/5050#pullrequestreview-6490278154)，这么做在 JDK 17 下会反复创建连接池和 SelectorManager 线程，回收还得看 GC 的时机。

单看我的代码，很容易把 `HttpClientStreamableHttpTransport.builder(...).build()` 当成只创建一个传输对象。翻进 SDK 2.2.1，它在里面又调了一次 `build()`。

```java
HttpClient httpClient = this.clientBuilder.connectTimeout(this.connectTimeout).build();
```

在 2.2.1 里，这个入口接收的是 Builder。我给每个无状态客户端建一个 JDK `HttpClient`，用一个很窄的 [SharedHttpClientBuilder](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/SharedHttpClientBuilder.java#L34-L54) 适配它。每次 `build()` 返回一个新的委托对象，实际请求都交给同一个底层客户端。连接池跟着客户端走，分页游标、身份上下文和停止信号跟着单次操作走。

代价是这段适配依赖 SDK 当前调用 Builder 的方式。连接超时必须和已经建好的客户端一致，其他重新配置会直接报错。以后升级 SDK，我会先看这里，再跑一遍[连接复用测试](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L166-L178)。

这回让服务端给每次操作都发一个 `Mcp-Session-Id`。客户端虽然不跨操作保留这个 ID，结束时还是要尝试用 DELETE 释放对方分配的资源。测试连续执行 12 次 `echo`。算上 12 次 DELETE，服务端应该收到 24 个请求。除了数请求，我还记录了 `exchange.getRemoteAddress().getPort()`。

```java
assertEquals(12, deletedSessions.size());
assertEquals(24, httpMethods.size());
assertTrue(new HashSet<>(ports).size() < 12, ports::toString);
```

为什么不要求端口数等于 1？连接池可以开多条连接。这里要抓的是「每次 POST 都建一个新客户端」或者「每次 DELETE 都建一个新客户端」这样的退化。在这个本机串行测试里，任意一边退化，通常就会看到至少 12 个不同的源端口。即使配置回调只执行了一次，也不能证明底层的 `build()` 只建了一个连接池。

### 配置连接池和填写凭证的时机也变了

复用以后，`customizeStreamableHttpClient` 对每个 wrapper 只执行一次。代理、连接超时可以在这儿设。如果在这里把某个租户的 Cookie 存进共享 Cookie 容器，下一次换人也可能沿用上一位的身份。

每次 POST 或清理用的 DELETE 都会经过 `httpRequestCustomizer`。同步回调可能阻塞，我把它放到了 Reactor 的 `boundedElastic` 上，两种构建方式都一样。回调仍然可能并发执行，不能用一个可变字段保存「当前用户」。至于只执行一次的客户端配置，`buildSync()` 在调用线程上执行，`buildAsync()` 在订阅后切到 `boundedElastic`。

另外我把 URL 和超时校验提到了构建阶段。空地址、缺少主机的 URL、非法端口以及空值或非正的超时都会被拒绝。处理地址也有个小坑，`?filter=a%26b` 如果先整体解码再按 `&` 切分，就把一个值拆成两段了。[最终的写法](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/McpClientBuilder.java#L965-L1003) 只解码需要比对的键，没被覆盖的查询项保留原始编码，POST 和 DELETE 用同一个端点。

## 从第二页开始，清理比发请求麻烦

开头的服务只返回一页工具。假设它给了一个 `nextCursor`，[fetchTools](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapper.java#L151-L178) 会用同一个 Session 继续查下一页，直到游标为空，再把工具按顺序交给 Toolkit。

分页有两种跑不完的情况。服务端反复给出 `a → b → a`，用一个局部 `HashSet` 记录访问过的游标就能拦住。如果它每次都给新游标，每页还都在几毫秒内返回，单次 HTTP 超时永远不会触发。所以我给整轮发现再套了一层 `timeout`。配置 10 秒，翻 20 页也共用这 10 秒。

### 第二页返回 404，谁来给 DELETE 填凭证

服务端先给 Alice 分配了会话，第二页却返回 400 或 404。SDK 在异常处理里会把当前会话换掉，再对旧会话调用 `invalidSession.close()`。继续点进 SDK 的 `close()`，里面单独做了一次 `closeGracefully().subscribe()`。

这次订阅未必带着原调用方的 Reactor Context。如果等 SDK 来清理时才取身份，可能会拿到会话 ID，却拿不到对应的凭证。

我的处理是在 [execute](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapper.java#L196-L218) 订阅时就取出本次的 `McpTransportContext`，传给本次 transport 的请求回调。即使 SDK 另起订阅，回调也知道自己属于谁。

[回归测试](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L180-L217) 同时让 Alice 和 Bob 翻页失败。服务端收到两个 DELETE 还不够，我把会话 ID 和租户头拼到了一起再做断言。两条记录必须分别是 `session-alice/alice` 和 `session-bob/bob`。

### 第二页还没发出去，调用方先取消了

这里我遇到了一条很直观的失败记录。

```text
expected: <[POST, DELETE]> but was: <[POST, DELETE, POST]>
```

我用两个 `CountDownLatch` 把第二页卡在填写请求头的回调里，然后取消查询。等服务端收到 DELETE，先让响应体开着，再放行回调。Java 这边的 Future 已经取消，服务端却又收到了第二页的 POST。

![第二页还在等请求头时发生取消，SDK 等待 DELETE 结束的窗口内可能发出多余请求。](/tech/agentscope-mcp/cancel.svg)

SDK 的 `DefaultMcpTransportSession.closeGracefully()` 会等 DELETE 完成或报错后才执行 `openConnections.dispose()`。在这段时间里，负责准备第二页的订阅还可能活着。要拦下这个 POST，得赶在请求构造器交给 SDK 之前。

[修复](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/main/java/io/agentscope/core/tool/mcp/McpClientBuilder.java#L1041-L1092) 集中在异步请求回调里，下面保留和时序相关的几行。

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

已经发出去的请求当然收不回。假如这是一次扣库存，不能因为调用方取消了等待就认定服务端一定没执行。

同一个请求回调还拦掉了 SDK 自动发起的独立 GET。SDK 2.2.1 在收到首个 POST 响应后，即使没拿到会话 ID 也可能尝试另开 GET 监听事件。这里仍然保留了 POST 返回的 `text/event-stream`，工具结果可能就在那条流里。

### DELETE 卡住了，能不能直接超时返回

直接在整个 `closeGracefully()` 外面套 `timeout`，调用方能按时返回，服务端却可能一直看见一条开着的 SSE 流。超时操作符会取消上游订阅。这个版本的 SDK 在正常结束和出错时都释放连接，取消却不会走到后面的 `then`。

我最后把清理的等待上限定为 `min(请求超时, 2 秒)`，其中一半分给 DELETE。比如请求超时设为 10 秒，清理最多等 2 秒，其中 DELETE 最多用 1 秒。这个 1 秒从准备 DELETE 请求就开始算，包含取凭证的回调和读取响应体。内层超时后取消 HTTP 交换、记录警告，让 SDK 有机会继续执行释放逻辑。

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

## 怎么验证这次改动

[这版代码](https://github.com/gaoxiaolei-s59/agentscope-java/commit/34741619a46abd7737a7de7995e30ac91c97cd9d) 一共改了 9 个文件。核心代码涉及 Builder、wrapper 基类、新增的无状态实现、共享 HTTP 客户端适配器和注册管理器。剩下四个文件是一份测试、一个示例和中英文文档。

想复现的话，先在仓库根目录用 JDK 17 跑这一个测试类。它自己启动本机 HTTP 服务，不依赖模型密钥。

```bash
mvn -T1C -pl agentscope-core -am test \
  -Dsurefire.failIfNoSpecifiedTests=false \
  -Dtest=StatelessMcpClientWrapperTest
```

我在干净副本上重跑了 53 个用例，全部通过。开头的双 Toolkit 实验是写文章时单独跑的，不计入这 53 个。要是只看三条测试，我会按这个顺序读。

- [100 个订阅者共享一次发现](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L519-L554)。先看怎么制造并发，再看取消 90 个订阅者以后，服务端到底收到了几次请求。
- [取消注册后另一方继续使用](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L573-L608)。这条把 Toolkit 的注册回滚和客户端内部的取消放到一起测。
- [准备第二页时发生取消或关闭](https://github.com/agentscope-ai/agentscope-java/blob/34741619a46abd7737a7de7995e30ac91c97cd9d/agentscope-core/src/test/java/io/agentscope/core/tool/mcp/StatelessMcpClientWrapperTest.java#L269-L322)。我在临时副本里把 `prepared.takeUntilOther(stopping.asMono())` 换成 `prepared`，两个参数化用例都在第 313 行多出了那次 POST。还原以后，两条都通过。

提交前完整构建在重跑后通过了 121 个模块。第一次卡在 Durable 模块的一条超时测试，换回原来的 MCP 代码也能单独复现。后来[维护者复审](https://github.com/agentscope-ai/agentscope-java/pull/5050#pullrequestreview-6504927680) 时在 JDK 17 上独立跑了 226 个相关测试，确认六项意见都已处理，通过了这次 Review。

回头看开头的记录，最容易误读的是最后那一行。端口没变，服务端却又收到了 `tools/list`。上一次查询的工具已经注册在各自的 Toolkit 里，那次查询用的 Session 也已经关掉了。下一次查询照样能复用池里的连接。
