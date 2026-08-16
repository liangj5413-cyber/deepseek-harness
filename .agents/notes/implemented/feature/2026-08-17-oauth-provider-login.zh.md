# Agent Note: 经 pi-ai 的已存储凭据机制实现 OAuth 提供方登录

Status: implemented

[English](2026-08-17-oauth-provider-login.md) | 中文

## Problem

harness 只通过 API key 为提供方路由完成认证。pi-ai 内置了仅以 OAuth 作为原生认证方式的提供方——已安装 catalog 中只有 `openai-codex`——但 `llm-pi-ai` 构造 `Models` 集合时不注入凭据存储、也不运行登录流程，因此这类路由的每个请求都会在发出之前以 `Provider is not configured` 失败。可配置提供方目录把这些仅 OAuth 路由整个排除（[[2026-08-13-oauth-only-providers-withheld]] 已取代），所以拥有付费 ChatGPT 账号的用户根本无法通过 harness 登录 Codex；`apiKeyEnv` 的变通办法存储的是一个没有任何环节会刷新的 token。

pi-ai 需要的管道其实已经存在：`resolveProviderAuth` 通过 `CredentialStore` 解析已存储的 OAuth 凭据、在存储锁内刷新它，而 `createModels` 接受该存储。缺失的是 harness 侧的骨架：一个以 harness 凭据 seam 为后端的存储、LLM seam 上的登录／登出／状态表面，以及一个运行流程并展示设备码步骤的配置界面。

## Decision

**LLM seam 新增 OAuth 表面。** `LlmAdapter` 新增可选的 `authStatus(provider)`、`login(provider, interaction)` 与 `logout(provider)`；`LlmRuntime` 把它们委托给拥有适配器（异步，因此未注册路由以 `NO_ADAPTER` 拒绝而不是同步抛错）。交互词汇表——`LlmAuthPrompt`（select/text）、`LlmAuthEvent`（device-code、auth-url、progress），可经 `signal` 取消——与提供方无关，且镜像 pi-ai 的 `AuthInteraction`，pi-ai 适配器直接桥接。`LlmConfigurableProvider` 新增 `auth?: 'api-key' | 'oauth'`，配置界面据此渲染正确的姿态。

**`llm-pi-ai` 每个插件实例持有一个 pi-ai `CredentialStore`，以 harness 凭据引用 seam 为后端。** 路由的 OAuth 凭据以 JSON 形式存于固定引用 `OAUTH_<路由>` 规范化（`openai-codex` 为 `OAUTH_OPENAI_CODEX`）之下，绝不进入 profile 字段。存储用进程内锁按提供方串行化变更，因为 pi-ai 的 token 刷新运行在 `modify` 内部，而 seam 本身没有锁。适配器把存储交给 `createModels`；已存储 token 于是按请求解析，并在过期时**自动刷新**。没有点名任何凭据的 profile 交给 pi-ai 的已存储凭据解析，而点名了 `apiKeyEnv` 的 profile 仍用该密钥认证（显式密钥是 pi-ai 最高优先级的覆盖）——对 Codex 而言那仍然是一个没有任何环节会刷新的 token。

**适配器驱动提供方自带的登录流程。** `login(provider, interaction)` 取路由的 `piProvider.auth.oauth`（无论 profile 是否点名密钥，`openai-codex` 都有），桥接交互，并把返回的凭据经存储持久化。`authStatus` 报告是否已存凭据、属于哪个账号 id；`logout` 移除它。目录现在以 `auth: 'oauth'` 提供具备 OAuth 能力的 catalog 路由；两种方法都不提供的提供方仍被排除。

**Web 界面以无头方式运行流程。** 新的 BFF 方法（`llm.authStatus`、`llm.loginStart`、`llm.loginStatus`、`llm.loginCancel`、`llm.logout`）为每条提供方路由编排一个进程内登录：后台流程用设备码方法回答 pi-ai 的方法选择——不需要 localhost 回调服务器，可无头运行——并把设备码步骤转发进轮询状态。Models 页面为 `oauth` 路由渲染登录面板：登录（先创建激活路由的空 profile）、验证链接 + 用户码、取消、失败、以及带账号显示的退出登录。OAuth token 永不经过线路传输；客户端只看到设备码步骤与最终状态。

## Alternatives considered

- **专用 OAuth 凭据存储，而不是字符串值 seam 里的 JSON** —— harness 凭据 seam 存字符串，新增一种提供方形态会波及 seam 契约、本地实现与每个配置界面，只为一条路由族。固定引用下的 JSON 让 seam 保持不变，脱敏后的 `describe()` 把该引用报告为已配置机密而不泄露 token。
- **在 harness 里实现设备码流程，而不是驱动 pi-ai 的** —— pi-ai 自带 `openaiCodexOAuth`，设备认证、轮询、PKCE 与刷新都已实现并经过验证；重写会重复 pi-ai 拥有、并随 OpenAI 端点变化而更新的协议知识。
- **Web 界面里的浏览器重定向登录** —— pi-ai 的浏览器流程在 1455 端口绑定 localhost 回调服务器；设备码流程严格更可移植（无回调端口，远程 GUI 也可用），方法选择以无头方式回答。浏览器方法仍可经 pi-ai 供未来的 CLI 使用。
- **先 CLI 后 Web** —— 用户面对的表面是 Web Models 页面；只交付 CLI 会让能力在用户工作的地方不可见。
- **用 `apiKeyEnv` 让 OAuth 路由保持密钥认证** —— 此前的变通办法；它存储一个没有刷新的 token，过期即失效。
- **在 `resolveProfiles` 里拒绝无密钥的仅 OAuth 路由** —— 这是仓库通常执行决策的地方，而目录过滤是 `cordis.yml` 条目可绕过的表面。即使对排除本身，也拒绝这样做：已存储的 profile 会在启动时拖垮命名空间里所有其他路由，用单提供方缺陷换总缺陷。目录姿态仍然是执行点；手写 profile 仍可在 OAuth 路由上点名 `apiKeyEnv` 并保持密钥认证。
- **把 `~/.codex/auth.json` 读进 pi-ai `CredentialStore`** —— 无需登录流程即可用 Codex，并复用 pi-ai 的刷新；但把 harness 绑到另一个工具对一个提供方的私有文件格式上。harness 改为运行自己的登录流程。

## Consequences

付费 ChatGPT 用户可以从 Models 页面登录官方 Codex，harness 会在刷新 token 有效期内自动续期；第三方中转站那条容易 503 的路径被完全绕开，因为请求经访问 token 直达官方 OpenAI 端点。

seam 新增三个可选适配器方法与一个目录字段；其他所有适配器保持默认（api-key 姿态、无状态、`UNSUPPORTED` 登录／登出），因此其余行为不变。在 api-key 方法之外还提供 OAuth 的六个提供方（`anthropic`、`github-copilot`、`kimi-coding`、`openrouter`、`radius`、`xai`）保持其 api-key 条目与密钥路径，原样不变。登录状态在内存中、进程内：进行中的登录不跨主机重启存活（已存储凭据会），两个客户端共享每条提供方路由的一个登录——等待期间再次发起登录是空操作。

OAuth token 以 JSON 存于 `OAUTH_<路由>` 凭据引用之下。脱敏器像对任何机密一样隐藏其值；引用名本身固定且文档化、不可由用户配置，因此不会与 `apiKeyEnv` 引用冲突。设备码流程是 OpenAI 的 15 分钟窗口；面板在流程落定或用户取消前一直展示验证码与验证链接。

## Testing

`packages/llm/llm-pi-ai/tests/store.spec.ts` 覆盖存储：引用推导、往返、按提供方的变更串行化、保持不变语义、删除、列表、把损坏与形状错误的值视为不存在、以及缺少凭据服务时明确失败。`packages/llm/llm-pi-ai/tests/oauth.spec.ts` 覆盖适配器：交互桥接（设备码事件与方法选择提示）、凭据持久化、登录前后的认证状态、登出、无 OAuth 方法时的 `UNSUPPORTED`、无存储时的 `MISSING_CREDENTIAL`、未知路由的 `NO_ADAPTER`。`packages/llm/llm/tests/topology.spec.ts` 覆盖运行时透传（委托、`NO_ADAPTER`、`UNSUPPORTED`）。目录姿态的变化更新了 catalog 与 dynamic-config 测试套件（`openai-codex` 为 `auth: 'oauth'`，其余为 `auth: 'api-key'`）。BFF 测试套件随五个新方法通过，Models 页面登录面板由驱动 fake client 走过登录、设备码展示、完成、失败与登出的组件测试覆盖。

无密钥快照通道不演练 OAuth 登录：流程需要 OpenAI 的在线授权端点，静态回放无法替代。BFF 编排与面板轮询由脚本化 fake 的单元／组件测试覆盖。
