# 架构与本地开发

本文件说明目录结构、模块职责、关键流程与本地开发方式。目标是让人在 10 分钟内看懂「一条 URL 进来，经过哪些代码，最后为什么是退出码 1」。

## 目录结构

```
kite-x402-conformance/
├─ src/
│  ├─ cli.ts                  # 命令注册、参数解析、报告输出、退出码
│  ├─ config.ts               # 环境变量 schema 与启动校验
│  ├─ networks.ts             # Kite 网络常量与 network 字段归一化
│  ├─ wire.ts                 # PAYMENT-* 头的 base64/JSON 编解码
│  ├─ eip712.ts               # EIP-712 域/结构散列、EIP-3009 摘要、65 字节签名解析
│  ├─ index.ts                # 库入口（供程序化调用）
│  ├─ checks/
│  │  ├─ types.ts             # CheckResult 模型与 pass/fail/skip 构造器
│  │  ├─ parse.ts             # C1/C2/C3/C7 共用的字段别名读取、自有属性隔离与一次性快照
│  │  ├─ c1-manifest.ts       # C1：清单一致性（12 条断言，纯函数）
│  │  ├─ c2-challenge.ts      # C2：402 挑战结构（10 条断言）
│  │  ├─ c3-authorization.ts  # C3：授权可构造（14 条断言）
│  │  ├─ c4-settlement-order.ts # C4：结算时序（12 条断言，输入为注入的四探针观测）
│  │  ├─ c5-replay-idempotency.ts # C5：重放幂等（14 条断言，纯函数）
│  │  ├─ c6-facilitator-errors.ts # C6：依赖失败语义矩阵（13 条断言）
│  │  ├─ c7-live-payment.ts   # C7：实盘付款证据判定（8 条断言，纯函数）
│  │  └─ c8-doctor.ts         # C8：环境自检（9 项，纯函数）
│  ├─ probes/
│  │  ├─ settlement-order.ts  # C4 runner：编排四探针，从 mock 日志生成可信观测
│  │  ├─ replay.ts            # C5 runner：三场景×两次尝试，从三组 mock 日志生成观测
│  │  ├─ facilitator-errors.ts # C6 runner：可控故障 facilitator 四场景
│  │  └─ environment.ts       # C8 runner：RPC 探针，fetcher 可注入
│  ├─ live/
│  │  └─ pay.ts               # C7 runner：报价、EIP-3009 签名、HTTP 提交、收据与链上核验、脱敏
│  ├─ report/
│  │  ├─ junit.ts             # JUnit XML serializer（转义、pass/fail/skip 映射）
│  │  └─ sarif.ts             # SARIF 2.1.0 serializer（fail→finding、skip→skippedChecks、Unicode 清洗）
│  └─ sandbox/
│     ├─ mock-services.ts     # 独立 mock upstream / facilitator / cache，各自持有请求日志
│     ├─ seller.ts            # C4 被测合成卖家，可注入 6 种结算时序缺陷
│     ├─ replay-seller.ts     # C5 有状态被测卖家，可注入 7 种重放/幂等缺陷
│     ├─ faulty-facilitator.ts # C6 可控故障 facilitator（断连 / 超时）
│     └─ error-seller.ts      # C6 被测卖家，可注入 3 种错误处理缺陷
├─ test/
│  ├─ c1-manifest.test.ts     # C1 清单比对、来源独立性、输入安全
│  ├─ c2-challenge.test.ts    # C2 正例、反例、别名、边界
│  ├─ c3-authorization.test.ts# C3 正例、拒付路径、窗口边界、归因
│  ├─ c4-settlement-order.test.ts # C4 四探针正例、时序反例、收据与 skip 边界
│  ├─ c5-replay-idempotency.test.ts # C5 三场景正例与空洞通过反例
│  ├─ c7-live-payment.test.ts # C7 判定层正例、级联失败、skip ≠ pass、机密扫描
│  ├─ pay-runner.test.ts      # C7 runner：注入 fetcher + 本地回环 CLI，含失败与脱敏反证
│  ├─ settlement-order-runner.test.ts # C4 runner 七种模式、信任边界、CLI 契约
│  ├─ replay-runner.test.ts   # C5 runner 八种模式、场景隔离、缓存自报反证、CLI 契约
│  ├─ eip712.test.ts          # 手写编码与 viem 逐字节比对、黄金值、签名解析
│  ├─ wire.test.ts            # 编解码与畸形输入
│  ├─ wire-reference-model.test.ts # wire 头候选解码的独立参考模型
│  ├─ parse-alias-reference-model.test.ts # 共享别名读取与一次性快照的独立参考模型
│  └─ networks.test.ts        # 网络归一化与确证标记
├─ examples/
│  ├─ mock-seller.ts          # 合成卖家：正常 / 坏样本两种模式的演示数据
│  └─ mock-payer.ts           # 合成付款方：对挑战签名并打印 PAYMENT-SIGNATURE
├─ docs/                      # 架构、CLI、检查项、测试、限制、证据、提交材料
├─ .github/workflows/ci.yml   # typecheck → test → build → CLI smoke
├─ .env.example               # 配置模板（不含真实密钥）
├─ CHANGELOG.md
└─ LICENSE                    # Apache-2.0
```

## 模块职责

| 模块 | 职责 | 不负责 |
|---|---|---|
| `cli.ts` | 解析命令与参数、发起 HTTP 请求、渲染报告、决定退出码 | 具体断言逻辑 |
| `config.ts` | 读取并校验环境变量；非法值启动即失败 | 业务判断 |
| `networks.ts` | 链 id、CAIP-2、端点与确证状态；把 `2368` / `"2368"` / `"eip155:2368"` 归一化 | 发起任何请求 |
| `wire.ts` | 头的编解码；畸形输入返回错误而不是空对象 | 判断协议是否合规 |
| `checks/types.ts` | 统一结果模型（`pass` / `fail` / `skip`）与严重级别 | — |
| `checks/c2-challenge.ts` | C2 的 10 条断言，纯函数，输入为状态码 + headers | 网络 IO、报告输出 |
| `checks/c3-authorization.ts` | C3 的 14 条断言，输入为两个头值 + 评估时刻；签名恢复是 CPU 计算，不联网 | 网络 IO、报告输出、链上状态 |
| `checks/c4-settlement-order.ts` | C4 的 12 条时序断言，输入为四个探针的可信观测；收据解码是纯计算 | 网络 IO、报告输出、探针采集（属 runner） |
| `checks/c5-replay-idempotency.ts` | C5 的 14 条重放断言，输入为三场景两次尝试的观测 | 网络 IO、报告输出、探针采集 |
| `checks/c1-manifest.ts` | C1 的 12 条清单一致性断言，纯函数 | 解析 YAML、发请求、判断清单来源真伪 |
| `checks/c6-facilitator-errors.ts` | C6 的 13 条依赖失败语义断言，输入为四场景可信观测与显式 `--policy` | 网络 IO、判断 402 与 5xx 哪种更优 |
| `checks/c7-live-payment.ts` | C7 的 8 条实盘证据断言，输入为 runner 注入的报价 / 自校验 / 提交 / 收据 / 链上观察 / authorizationState 观察 | 网络 IO、签名、读私钥值 |
| `checks/c8-doctor.ts` | C8 的 9 项环境断言，输入为 RPC 探针结果与配置 | 网络 IO、签名、读私钥值 |
| `live/pay.ts` | C7 runner：构造并本地校验 EIP-3009、提交付款、解析收据并绑定 `transactionHash` / `to` / `blockNumber`、核验链上 Transfer 与收据区块的 `authorizationState(payer, nonce)`、扫描机密泄漏 | 判定层断言、报告输出、保管私钥 |
| `probes/facilitator-errors.ts` | C6 runner：启动故障 facilitator + 合成卖家，从 mock 日志生成四场景观测 | 判定断言、报告输出 |
| `probes/environment.ts` | C8 runner：`eth_chainId` / `eth_getCode` 只读探针，fetcher 可注入 | 判定断言、签名、广播 |
| `report/sanitize.ts` | 报告层共享文本清洗：孤立 surrogate、U+FFFE/U+FFFF、非法 C0 控制字符统一替换 U+FFFD，保留有效代理对与 tab/LF/CR | 改变 verdict / 退出码 |
| `report/junit.ts` | 把 CheckResult 序列化为 JUnit XML，转义所有服务可控文本 | 改变 verdict / 退出码 |
| `report/sarif.ts` | 把 CheckResult 序列化为 SARIF 2.1.0 finding 日志，`skip` 写 `skippedChecks`，按清洗后的 ruleId 建立 `driver.rules` 保证引用完整 | 改变 verdict / 退出码 |
| `probes/settlement-order.ts` | C4 runner：启动 sandbox、顺序发四个探针、从 mock 日志生成观测 | 判定断言（交给 checks）、报告输出 |
| `probes/replay.ts` | C5 runner：三场景各两次尝试，从三组 mock 日志生成观测；规范化矛盾并保留原始证据 | 判定断言、报告输出 |
| `sandbox/mock-services.ts` | 独立 mock upstream / facilitator / cache；各自持有可 drain 的请求日志 | 判定合规性 |
| `sandbox/seller.ts` | C4 被测合成卖家，7 种模式（含 6 种结算时序缺陷） | 采集观测；它只是被测对象 |
| `sandbox/replay-seller.ts` | C5 有状态被测卖家，按场景隔离签名/nonce 状态，8 种模式（含 7 种缺陷） | 采集观测；它只是被测对象 |
| `checks/parse.ts` | 字段别名读取（`amount`/`maxAmountRequired` 等），`ownValue()` 只读自有属性、`snapshotOwnRecord()` 一次性复制为 null-prototype 快照，供 C1/C2/C3/C7 共用 | 判断合规性；改动 C4/C5 的原型继承拒绝契约 |
| `eip712.ts` | 手写 EIP-712 域分隔符与结构散列、EIP-3009 摘要、65 字节签名解析（含 v 与低 s 判定） | 决定断言级别 |

依赖方向：`cli → probes → sandbox → checks → (wire, networks, eip712)`，另有 `cli → checks` 与 `cli → live/pay → checks`。`config` 只被 `cli` 使用；`verify` 不读环境变量。`checks` 内部不发请求、不读环境变量，因此可以用固定输入做单测——C3 的 `now` 也是这样从 runner 注入的，否则测试会随系统时钟漂移。runner 可以以任何方式产生观测，但 C4 / C5 的 `settled` / `upstreamCalled` / `cacheHit` 必须来自独立 mock 日志；seller 自报的头部只进入 `responseHeaders` 作证据，不参与判定。`verify` 与 `verify-replay` 都不读环境变量。

`eip712.ts` 不调用 viem 的 `hashTypedData`，而是显式拼每一段字节：签名失败时，唯一能定位问题的产物是 domain separator 与 struct hash，而不是一个不透明摘要。代价是这段编码必须被独立验证，所以 `test/eip712.test.ts` 同时做了两件事——与 viem 的 `domainSeparator` / `hashTypedData` 逐字节比对，以及固定一组 Kite testnet 的黄金值。

## 关键流程：一次 `check`

```
1. cli 解析参数 → config.loadConfig() 校验环境变量（非法则退出 3）
2. 发起 GET（AbortSignal.timeout，默认 10s）
   └─ 传输层失败 → 打印 "transport failure"，退出 3（不当成协议结论）
3. 把响应头平铺成 Record<string,string>
4. checkChallenge({status, headers, expectedNetwork, expectedPayTo})
   ├─ c2.status      状态码是否 402
   ├─ c2.header      是否存在 PAYMENT-REQUIRED（大小写不敏感）
   ├─ c2.decode      base64 / base64url / URL 编码 → JSON
   ├─ c2.version     x402Version === 2
   ├─ c2.scheme      accepts[0].scheme === "exact"
   ├─ c2.network     network 归一化后等于期望的 CAIP-2
   ├─ c2.asset       资产地址通过 isAddress
   ├─ c2.pay-to      收款地址通过 isAddress
   ├─ c2.amount      maxAmountRequired/amount 为正整数原子单位
   └─ c2.pay-to-match 配置了期望收款地址时比较
5. 汇总 pass/fail/skip → 渲染（人类可读或 --json）
6. 退出码：有 critical 失败 → 1；仅 warning 失败 → 2；否则 0
```

前置断言失败时，后续依赖它的断言记为 `skip` 而不是 `fail`，避免一个根因刷出十条红字；同时报告底部明确提示「skip 不代表通过」。

## 关键流程：一次 `check --pay`（C7）

```
1. cli 校验 --pay + KITE_PAYER_PRIVATE_KEY（缺失 → exit 3，不联网）
2. 与 dry-run 共用第一次 GET 的 402 响应，先跑 10 条 C2
3. C2 有 critical 失败 → 把失败 id 放入 preflight，runner 不签名不提交
4. live/pay.ts 从 accepts 中选一份无歧义报价；别名冲突 / unsafe number / 零金额 / 错链 / 错收款方 / 短超时 → c7.quote fail
5. privateKeyToAccount(...).signTypedData() 本地签 EIP-3009；提交前跑一遍完整 C3（14 条）
6. 第二次 GET 带 PAYMENT-SIGNATURE → 目标是调用方 URL（不是挑战自报 resource.url）
7. 解析 2xx 的 PAYMENT-RESPONSE → txHash；缺头 / success=false / 非法 hash → c7.receipt fail
8. eth_getTransactionReceipt(txHash) → transactionHash / to / status 0x1 / blockNumber 绑定 + ERC-20 Transfer(from,to,value,asset) 四项匹配 → c7.chain pass
9. eth_call authorizationState(payer, nonce) at receipt.blockNumber（非 latest）→ 规范 ABI bool true → c7.nonce pass
10. 报告生成前扫描全部可输出字段：私钥 / 原始签名 / 完整付款头出现即 c7.secrecy fail
11. 汇总 C2 + 8 条 C7 → 渲染；runner 传输失败 exit 3，conformance 失败 exit 1/2
```

HTTP 与 JSON-RPC 的 fetcher、时钟、nonce 工厂都可注入；`src/checks/c7-live-payment.ts` 是纯函数，只接受布尔量和哈希，因此不需要私钥就能对攻击输入做单测。`--no-chain-verify` 或无 RPC 时第 8、9 步记为 `skip`，不会被当成 pass。本仓库没有 live 记录，测试用公开测试键 + 本地回环合成服务跑完整链路。

## 关键流程：一次 `authorize`

```
1. cli 解析参数
   ├─ 挑战来源：<url> 现取 402，或 --challenge <path> 读已保存的载荷（离线模式）
   └─ 载荷来源：--payment-signature <value|@path>
2. now 由 runner 决定：系统时钟，或 --now 指定的时刻
3. checkAuthorization({challengeHeader, paymentHeader, expectedNetwork, now, ...})
   ├─ c3.challenge        挑战可解码且含支付选项
   ├─ c3.payment          载荷可解码为 JSON 对象
   ├─ c3.payload-version  x402Version === 2
   ├─ c3.payload-shape    authorization 六个字段齐全且类型正确
   ├─ c3.accepted-binding payload.accepted 与挑战选项逐字段一致
   ├─ c3.binding-payto    authorization.to === 报价 payTo
   ├─ c3.binding-value    authorization.value === 报价金额（bigint 比较）
   ├─ c3.address-sanity   from/to 非零且互不相同
   ├─ c3.domain-config    extra.name / extra.version 可用，chainId 与 asset 可解析
   ├─ c3.window           validAfter <= now 且 validBefore >= now + 6
   ├─ c3.window-span      剩余可重放时间不超过 maxTimeoutSeconds（warning）
   ├─ c3.signature-format 65 字节 r‖s‖v，v ∈ {27,28}
   ├─ c3.signature-low-s  s <= n/2
   └─ c3.signature-recovery 复算 digest 后 ecrecover === authorization.from
4. 汇总 pass/fail/skip → 渲染（人类可读或 --json，附带 evaluatedAt）
5. 退出码规则与 check 相同
```

`c3.signature-recovery` 是唯一会做多次椭圆曲线运算的断言：失败时它会把 `version` 与 `chainId` 的各种组合重新算一遍，用来判断「客户到底对着哪个域签的」。这段计算在 `authorize` 里是可观测的（报告耗时约毫秒级），不构成性能问题。

## C4：sandbox runner + 纯判定层

C4 与 C2/C3 的一个关键差别：它的输入无法从一次客户端响应推出。`upstreamCalled` 与 `settled` 是服务端内部事件，服务端可以在自己的响应头里声称「已结算」而实际什么都没做。因此判定与采集必须分层：

```
x402conf verify
   │
   ├─ src/probes/settlement-order.ts  runner
   │    ├─ start mock upstream      （独立 HTTP 服务，持有请求日志）
   │    ├─ start mock facilitator   （独立 HTTP 服务，持有请求日志）
   │    ├─ start sandbox seller     （被测对象，可注入 6 种缺陷）
   │    └─ 四个探针顺序执行
   │         ├─ 每轮前 drain 两个 mock 的日志
   │         ├─ 请求 seller，等响应体读完
   │         └─ 从 mock 日志生成 upstreamCalled / upstreamStatus / settled / settlementStatus
   │
   └─► ProbeObservation[] ──► checkSettlementOrder() ──► 12 条 CheckResult
                              （纯函数、不发请求、不读环境）
```

seller 的响应头只作为 `responseHeaders` 进入收据校验，不参与上述四个字段。`forged-claim` 模式专门反证这一点：它返回合法-looking 的 `PAYMENT-RESPONSE`，却从不调用 facilitator；`c4.upstream-success.receipt` 会通过，`c4.upstream-success.settled` 必须失败。

`--json` 报告带 `sandbox.captures`（两个 mock 的原始请求日志）与 `sandbox.observations`，可以独立于 seller 自述复核每条观测的来源。退出码沿用统一契约：0 全过 / 1 critical 失败 / 2 warning 失败 / 3 参数或运行错误；位置参数会被明确拒绝，避免 `verify free-access` 静默降级成 `none` 后给出全绿。

这是**内置 sandbox 证据**：没有真实 facilitator、没有链上交易、没有 live 记录。库入口仍可直接调用 `checkSettlementOrder` 传入自己的观测；接真实服务需要等价遥测，尚未实现。

关键流程：一次 `verify`

```
1. 校验 --defect（只允许 7 种内置模式）与 --timeout；均失败则退出 3
2. 起三个 127.0.0.1 临时端口服务（upstream / facilitator / seller）
3. 四个探针顺序请求 seller；seller 自己调用 /verify、上游与 /settle
4. 每个探针后读 mock 日志生成一条 ProbeObservation
5. checkSettlementOrder({ observations }) → 12 条结果
6. finally 关闭全部服务；渲染报告并按退出码契约返回
```

## C5：sandbox runner + 纯判定层

C5 和 C4 面对同一个限制：`settled` / `upstreamCalled` / `cacheHit` 都是服务端内部事件，客户端响应无法证明。所以 `checkReplayIdempotency({ scenarios })` 也是纯函数，输入由 runner 注入：

```
x402conf verify-replay
   ├─ src/probes/replay.ts          runner：三场景 × 两次尝试
   ├─ src/sandbox/replay-seller.ts  被测对象（有状态，按场景隔离重放记录）
   └─ 独立 mock upstream / facilitator / cache
          ↓
   ReplayScenarioObservation[]  ─→  checkReplayIdempotency()  ─→ 14 条 CheckResult
   （观测只取自 mock 日志）           （纯函数、不发请求、不读环境）
```

`seller` 自报的 `x-c5-cache-claim` 只进入 `responseHeaders` 作证据。`idem-cached-rebill` 产生的「缓存命中却仍结算/转发」会被规范化为 `cacheHit: false` 并保留原始冲突到 `sandbox.contradictions`，让 `cached` / `no-rebill` / `no-forward` 三条亏钱断言照常失败；否则整组场景会因输入矛盾被判非法、其余 12 条全部 skip。

三个场景各有自己的 `first-settled` 前置断言：首次没结算成功时，该场景的「未二次结算」是空洞的。这个前置不是可有可无——复审时曾发现 `nonceReuse` 缺这条会导致全套 12 绿却什么都没验证，现已补齐。库入口仍可直接调用 `checkReplayIdempotency` 传入自己的观测；接真实服务需要等价遥测与链上 `authorizationState`，尚未实现。

## 设计决策

1. **fail-closed**：读不到、解不出、字段缺失，一律判失败或跳过，绝不默认通过。宁可让人去排查，也不给出虚假的成功结论。
2. **对命名容忍、对存在性严格**：SDK 版本间字段名不一致（`maxAmountRequired` / `amount`），检查器接受别名；但字段完全没有时直接失败，不猜默认值。
3. **未确证的东西不硬编码**：mainnet 的 RPC 与浏览器地址没有公开确证来源，`networks.ts` 里保留为 `null` + `verified: false`，由配置补齐，报告里会提示。
4. **传输失败与协议失败分开**：连不上是退出码 3，不是「该服务不合规」。这条区分决定了 CI 里能否自动重试。
5. **checks 是纯函数**：不读环境、不发请求，因此可以离线、可重复、可被任何 runner 复用（未来的 watch 模式、批量模式都基于它）。

## 新增一个检查项

以已实现的 C5（`src/checks/c5-replay-idempotency.ts`）为例，按现有约定扩展：

1. 先把规格写进 `docs/CHECKS.md`——它是判定逻辑唯一来源，代码与它不一致时改代码。
2. 在 `src/checks/` 新建模块，导出 `checkXxx(input): CheckResult[]`；断言 id 用 `cN.*` 前缀，级别在 `critical` / `warning` 中选，并写清 `detail` 里人能看懂的亏损原因。
3. 写 `test/cN-*.test.ts`：正例 1 个、反例 ≥3、边界 ≥1；每个反例只偏离正例一个字段。
4. 在 `src/index.ts` 导出；需要外部数据的部分由 runner 注入，检查器不读环境、不发请求。
5. 同步 `docs/LIMITATIONS.md`、`docs/TESTING.md`、`CHANGELOG.md` 的测试数与状态。
6. `npm run check` 全绿、再经独立对抗性复审后提交。C5 的复审曾查出「首次未结算却全套绿灯」的空洞通过——代码忠于当时的规格，是规格本身缺前置断言；写规格时要主动找这类缺口。

## 本地开发

```bash
npm ci
npm run dev -- check http://localhost:8080/v1/echo   # 直接跑源码
npm run test:watch                                   # 测试热跑
npm run check                                        # typecheck + test + build
npm run example                                      # 起合成卖家，配合 dev 使用
npm run verify:sandbox                               # 跑 C4 四探针（12 条断言）
npm run verify:sandbox -- --defect forged-claim      # 反证：自报收据不等于真实结算
npm run verify:replay                                # 跑 C5 三场景（14 条断言）
npm run verify:replay -- --defect idem-cached-rebill  # 反证：自报缓存命中却仍二次扣款
```

## 构建与发布

```bash
npm run build          # tsc -p tsconfig.build.json → dist/
npm pack --dry-run     # 确认发布内容不含密钥与多余文件
npm publish --access public
```

发布前必须确认：`npm run check` 全绿、`CHANGELOG.md` 已写、`git status` 无未提交改动、`npm pack --dry-run` 列表里只有 `dist/` 与文档。

## 扩展点

`probes/` 已落地两个 runner（`settlement-order.ts`、`replay.ts`），但都只覆盖内置 sandbox，不是通用周期探测器。`report/` 已落地 JUnit XML 与 SARIF 2.1.0 两种序列化器，没有未实现的空壳文件：

| 层 | 当前状态 | 后续职责 / 触发条件 |
|---|---|---|
| `probes/settlement-order.ts` | ✅ 已实现 | C4 sandbox 四探针；接真实服务需要对方指向同一组 mock 或提供等价遥测 |
| `probes/replay.ts` | ✅ 已实现 | C5 sandbox 三场景×两次尝试；接真实服务需要等价遥测与链上 `authorizationState` |
| `probes/` 周期探测 | ❌ 未实现 | 可用性、结算成功率的长期时序数据；C1 探针稳定后再做 |
| `report/junit.ts` / `report/sarif.ts` | ✅ 已实现 | 只序列化 verdict，不改退出码；HTML 报告暂无需求 |
| `report/` HTML 输出 | ❌ 未实现 | 仅规划，未落空壳代码 |

新增层时保持同样的约束：纯函数优先、不读环境、失败必须显式。
