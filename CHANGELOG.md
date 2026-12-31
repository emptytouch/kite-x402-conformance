# Changelog

格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Fixed

- **C1 清单路径 URL 归一化漂移 fail-open**：此前 `src/manifest.ts` 的 `validPath` 只拦截 `//`、`/\`、编码分隔符 `%2f`/`%5c`、控制字符与 fragment，未拦截路径中出现于非首位的反斜杠与 `.` / `..` 点段（含 `%2e`）。而 `src/probes/manifest.ts` 用 `new URL(entry.path, base)` 拼接探针目标，WHATWG URL 在特殊 scheme 下把 `\` 当作 `/` 并折叠点段：声明 `/v1\..\admin` 的清单通过解析，实际却请求 `https://seller.example/admin`，观测仍以声明路径记录，C1 给出 12/12 全绿、exit 0——从未探测清单声明的端点。现抽出 `isVerbatimPath()` 作为清单解析与探针 runner 共用的唯一权威路径校验，逐段比较声明路径与 `new URL()` 解析后的 pathname（解码后必须逐段一致），并显式拒绝反斜杠、点段、编码分隔符等会被 URL 层改写的写法；探针 runner 对绕过解析器的直接调用再做一次防护。新增 `test/manifest-path-reference-model.test.ts`（5 个：独立实现的 verbatim-safe 路径规格、直接差分 `isVerbatimPath`、JSON/YAML 双格式 35 条手工向量 + 4 种子 × 150 生成路径、端到端 12/12 假绿复现与正当路径 verbatim 探测）。十项非等价变异反证全部 KILLED，恢复后字节一致且全量 503/503 通过。**本仓库仍无 live 记录**

- **共享 payload 解析的原型链隔离与一次性快照（C1/C2/C3/C7）**：此前 `src/checks/parse.ts` 的别名读取用 `record[key]` 直接取值，且 `pickRecord` / `pickPaymentOptions` 把原始嵌套对象直接交给下游。当 `Object.prototype` 被注入 `amount` / `payTo` / `network` / `scheme` 等字段，或报价字段由 getter 支撑时，校验期与判定期可能读到不同值：C2/C3 会把原型字段当作合法报价，C7 `readQuote()` 可能按被换值的金额或收款方签名。现新增 `snapshotOwnRecord()`（一次性把自有可枚举属性复制到 null-prototype 对象）与 `ownValue()`（只读自有属性），所有别名读取统一走 `ownValue()`，嵌套记录与 payment options 返回一次性快照；C2 / C3 / C7 顶层 envelope 与递归解析同步接入快照。`asRecord()` 保留为原始 type guard，避免破坏 C4/C5 显式拒绝原型继承的既有契约。端到端污染 `Object.prototype` 后 C2 精确报出 5 项 fail、`readQuote()` 拒绝报价。同步新增两套独立参考模型 `test/parse-alias-reference-model.test.ts`（6 个：4 种子 × 60 步确定性语料共 240 条、规范别名顺序/等价/冲突、unsafe integer、原型链隔离、getter 一次性快照、嵌套与 option reader 的快照边界、Object.prototype 污染端到端）与 `test/wire-reference-model.test.ts`（5 个：独立实现 base64/base64url/percent 编码候选生成与解码、fail-closed、首候选顺序、大小写无关 header 查找、encode/decode 往返），不调用生产函数推导期望值。九项非等价变异反证（`ownValue` 回退 `record[key]`、去掉快照边界、unsafe integer 判定漏检、option 不快照、去掉 percent 解码、去掉 base64 解码、header 大小写敏感、忽略别名冲突、去掉别名归一化）全部 KILLED，恢复后 `src/checks/parse.ts` 与 `src/wire.ts` 字节一致且全量 498/498 通过。**本仓库仍无 live 记录**

- **C7 链上证据强绑定**：此前 `verifySettlement()` 按 `txHash` 请求 `eth_getTransactionReceipt` 后，只核对 `status` 与 ERC-20 `Transfer` 日志，未校验收据的 `transactionHash` 与 `to`，也未校验 `blockNumber`；`verifyAuthorizationState()` 则用 `"latest"` 查询 `authorizationState(payer, nonce)`。两处缺口使错配 / 代理 RPC 返回另一笔成功交易的收据、或本次未消费而后续交易消费了 nonce 时，C7 仍可能给出链上已验证的结论。现 `c7.chain` 要求收据 `transactionHash` 等于请求 hash（大小写无关）、`to` 等于报价资产（地址等价）、`status` 为 `0x1`、`blockNumber` 为可归一化的规范 hex（前导零与大写 `0X` 归一，非法则 fail-closed），并把该 `blockNumber` 写入 `ChainObservation`；`c7.nonce` 的 `eth_call` 固定在该收据区块而非 `latest`，断言标题与 CLI 报告 JSON / notes 同步写明绑定范围。同步修正 `docs/LIMITATIONS.md`「明确不做」#7 与 CHANGELOG `Planned` 中关于 C7 未调用 `authorizationState` 的陈旧表述。测试 468→487（C7 runner +10、报告层一致性 +9）；九项非等价变异反证（关闭 txHash / to / blockNumber 校验、改回 latest、去掉区块号归一化、SARIF 未清洗 rule 键、关闭 C0 / surrogate 清洗、关闭 `&` 转义）全部 KILLED，恢复后字节一致且全量 487/487 通过。**本仓库仍无 live 记录**

### Added

- **报告层跨格式一致性与共享文本清洗**：抽出 `src/report/sanitize.ts`（`sanitizeReportText`），JUnit 与 SARIF 共用同一套孤立 surrogate / U+FFFE / U+FFFF / C0 控制字符清洗（保留有效代理对与 tab / LF / CR），`sanitizeSarifText` 保留为兼容别名并由包根导出；SARIF `driver.rules` 改用**清洗后的 ruleId** 作去重键，保证 `results[].ruleId` 与 `run.properties.skippedChecks[].id` 在恶意 id 清洗碰撞时仍无重复描述符且全部可解析（SARIF 2.1.0 §3.19.5）。新增 `test/reporter-consistency.test.ts`（9 个）：共享清洗契约、恶意字段非法码元扫描、rule 引用完整性、37 条结果矩阵计数一致、critical/warning 映射与 skip 不降级，以及 `verify --defect free-access` 在 terminal / json / junit / sarif 四种 reporter 下退出码与失败断言完全一致
- **SARIF 2.1.0 reporter（`--reporter sarif`）**：面向 GitHub Code Scanning / 静态分析消费者的报告格式，补齐 `docs/LIMITATIONS.md` 中「未实现」的报告项。新增纯函数 `src/report/sarif.ts`（`formatSarifReport` / `sanitizeSarifText`）并从 `src/index.ts` 导出；CLI 的 `--reporter` 扩展为 `terminal|json|junit|sarif`，所有产出判定结论的命令共用。与 JUnit 的一结果一 `testcase` 不同，SARIF 是 finding 格式：只把 `fail` 变成 finding（`critical` → `error`，`warning` → `warning`），`pass` 不生成 finding，`skip` 显式写入 `run.properties.skippedChecks`，避免未判定断言看起来像通过；`run.properties.summary` 保留 `total / passed / failed / skipped` 与 `command / target / network / notes / durationMs`。规则元数据只来自自有 `CheckResult.id` / `title`，绝不从服务可控 `detail` 推导；所有动态文本经 `sanitizeSarifText()` 剔除 C0 控制字符（保留 tab / LF / CR）、孤立 surrogate 与 U+FFFE / U+FFFF，有效代理对与合法 Unicode 保留。reporter 不改变退出码；未知 reporter 与 `--json` 冲突仍退出 3。测试 455→468（+13）；五项非等价变异反证（level 反转 / 丢弃 skippedChecks / 关闭 C0 清洗 / 关闭 surrogate 清洗 / 移除 sarif 分支）分别使 3 / 2 / 2 / 1 / 6 个用例变红，恢复后字节一致且全量 468/468 通过。**本仓库仍无 live 记录**

- **C7 显式 opt-in 实盘付款与结算证据（`check <url> --pay`）**：方案 W4 的 `--pay` 落地。新增纯判定层 `src/checks/c7-live-payment.ts`（7 断言：mode / quote / authorization / submission / receipt / chain / secrecy）与可注入 HTTP + JSON-RPC fetcher 的 `src/live/pay.ts`。默认 `check` 只读不签名；只有显式 `--pay` 且配置 `KITE_PAYER_PRIVATE_KEY` 才签 EIP-3009、提交 `PAYMENT-SIGNATURE`、解析 `PAYMENT-RESPONSE`，并默认用 `eth_getTransactionReceipt` + ERC-20 `Transfer` 日志（from / to / value / asset 四项全匹配）核验链上转账。报价别名冲突 / unsafe number / 零金额 / 错链 / 错收款方 / 短超时 fail-closed；提交前跑完整 C3 自校验，C2 critical 失败直接阻止签名；提交目标是调用方给的 URL，不是挑战自报的 `resource.url`。私钥、原始签名与完整付款头永不进入终端 / JSON / JUnit / EVIDENCE，`c7.secrecy` 在报告生成前扫描全部可输出字段。提交传输失败按 runner error 退出 3，非 2xx / 缺收据 / 链上失败按 conformance 退出 1；`--no-chain-verify` 或无 RPC 时 `c7.chain` 是 skip 且命令退出 3，绝不写成「链上已验证」。两轮独立复审又修掉八处真实缺口：空 / 全 skip 的 C3 结果不再算授权通过；`PAYMENT-RESPONSE` 必须有显式 `success: true`（只有 hash 不够）；C3 自校验抛错时不再靠空 `.every()` 误放行；`KITE_RPC_URL` 在 `--pay` 中真正生效；链上 skip 不再 exit 0；RPC chainId 未校验；`authorize` 的 critical skip 仍 exit 0；非 http RPC URL 未前置校验。十三项变异反证：关闭密钥泄漏断言 / 链上失败判定 / tx hash 格式校验 / 金额别名冲突 / Transfer 日志匹配 / CLI 缺键校验 / 空 C3 结果防线 / 显式 success 校验 / RPC 配置回退 / 链上 skip 退出码 / RPC chainId 校验 / `authorize` critical skip 退出码 / 非 http RPC URL 前置校验，对应测试分别 2 / 1 / 1 / 2 / 1 / 1 / 1 / 1 / 1 / 1 / 1 / 1 / 1 个变红，恢复后全绿。测试 367→418（C7 判定层 21 + runner 与 CLI 30）。**本仓库仍无 live 记录**：本地回环测试用的是公开测试键、合成卖家与 mock JSON-RPC，见 `docs/EVIDENCE.md`
- **C6 facilitator 错误语义矩阵 + `verify-errors`**：方案 §3.4 P1 落地。新增纯判定层 `src/checks/c6-facilitator-errors.ts`（13 断言：四场景 × status/no-forward/no-settle + 输入快照）、可控故障 facilitator（`unreachable` 断连 / `timeout` 延迟到卖家超时之后）、合成卖家与 runner。四场景为 verify / settle 各自的不可达与超时；`--policy 402|5xx` 让调用方声明期望语义（axum 模板统一 402，部分 TS 栈用 5xx），未知策略在边界拒绝而非默认。观测只取独立 mock 日志，`/settle-ok` 保持健康以暴露「依赖失败仍强行结算」。三种缺陷（forward-on-verify-error / settle-on-error / wrong-status）分别精确触发对应断言。变异反证：关闭 `no-forward` 判定后 4 个用例变红，恢复全绿。测试 310→345
- **C8 `doctor` 环境自检**：方案 §3.4 P1 / W4 落地。新增 `src/checks/c8-doctor.ts` 与可注入 fetcher 的 `src/probes/environment.ts`，检查链配置、RPC 可达与实际 chainId、资产地址是否有字节码、facilitator / 收款方 / 私钥是否配置。未确证端点不硬编码（mainnet 报 warning 而非假装已验证）；JSON-RPC 的 HTML 响应、error 对象、非安全整数 chainId 与非法 hex 全部 fail-closed；私钥只报「已配置/未设置」，值永不进入报告，且不发交易。测试注入 fetcher 不访问外网。变异反证：把私钥状态改为写入值后用例变红，恢复全绿。测试 345→367
- **JUnit XML reporter（`--reporter junit`）**：方案稿验收项此前唯一未落地的报告格式。新增纯函数 `src/report/junit.ts` 与 CLI `--reporter terminal|json|junit`，五个产出判定结论的命令共用；`--json` 保留为 json 别名，与冲突的 `--reporter` 同时出现时退出码 3，不静默选一种格式。pass → 空 `testcase`、fail → `<failure type=critical|warning>`、skip → `<skipped>`（skip 永不作 pass），计数与终端报告一致；所有服务可控文本做 XML 转义并剔除 XML 1.0 非法控制字符，防止挑战方注入假通过用例；sandbox / 无 live 结算声明进 `<system-out>`；`time` 按实测耗时输出。reporter 绝不改变退出码——变异为 `junit` 一律返回 0 后 CLI 用例变红，恢复全绿。用 Python `xml.etree.ElementTree` 实测解析良性（12/0 exit 0）与 `bad-receipt`（1 failure exit 1）两份报告。测试 290→310，`docs/CLI.md` / `LIMITATIONS.md` / `TESTING.md` / `SUBMISSION.md` / `README.md` 同步
- **C4 带查询串结算调用漏检 fail-open**：C5 探针已把 `/settle?...` 识别为真实结算，C4 却用 `call.path === "/settle"` 精确匹配；mock facilitator 记录的正是含 query 的原始 URL。把 `charge-on-error` 缺陷改为发 `/settle?source=charge-on-error` 后，卖家在上游 503 时确实结算，但 C4 的 `failedIds` 为空、12/12 全绿、exit 0——违规收费被漏检。现抽出共享 `isSettlePath()`（`src/sandbox/mock-services.ts`）供 C4 / C5 两个探针共用，消除两套路径匹配的再次漂移；`charge-on-error` 缺陷保留带 query 的 settle 作为端到端反证。变异反证：C4 回退精确匹配后 `a query-suffixed settle call is still a real settlement` 变红，恢复后 C4/C5 探针 40/40、全量 290/290 通过。测试从 289 增至 290
- **两轮对抗复审修复两个 fail-open（C1 / C5）**：独立对抗审计 + 一己复现交叉验证，各构造出可复现的「零 fail、exit 0」路径。① C1：清单同一 path 声明两条链（如 2366 + 2368）而服务只返回一条链的挑战时，`compareValues` 观测驱动让两条观测都匹配同一条声明，虚假链从未比对——12/12 全绿，客户按清单签名必然被拒。现 `c1.network-match` 增加反向覆盖：双方都有该 path 时，声明的每条链都必须被观测到；path 完全没探测仍归 `c1.no-ghost`，不重复报错。② C5：`nonceReuse` 场景原本只有 first-settled / no-rebill / rejected，缺 `no-forward`；重签 nonce 返回 402、不结算、却仍转发上游交付付费内容时 13/13 全绿。现新增 `c5.nonce-reuse.no-forward`（断言 13→14）与 seller 缺陷 `nonce-reuse-forward` 做端到端反证，`nonce-reuse-bypass` 也因确会转发而同步反映第三条失败。两项均做非假绿变异验证：移除 C1 反向检查 → 3 红，移除 C5 断言 → 8 红，恢复后全绿。C1 的独立复审又发现一个由修复引入的误判回归：runner 原只用 `pickPaymentOption` 取挑战第一个 `accepts`，合法多链服务（挑战同时广告 2368 + 2366）只产出一条观测，反向检查会把 2366 误判为虚假链；现 runner 改为对每个 `accepts` 选项各产出一条观测（各自独立做别名冲突与 unsafe number 检查），变异回退后对应用例变红。C5 的 `idem-cached-rebill` 统计从 10 passed 变为 11 passed（断言总数 13→14），四处文档 CLI 快照同步。测试从 282 增至 289，`docs/CHECKS.md` / `docs/TESTING.md` / `docs/SUBMISSION.md` / `README.md` 同步
- **安全敏感字段别名冲突扩展至 payTo / asset / network（C1 / C2 / C3）**：此前别名冲突 fail-closed 只覆盖 `amount`；`docs/CHECKS.md` 契约要求所有别名字段值不同即失败，但 C2 的 `c2.pay-to` / `c2.asset` / `c2.network` 用静默取首个别名的读取，C3 的 accepted binding 同样如此，C1 探针只构造 `amountRead.conflicting`。实测一份报价同时含 `payTo: 0x1111…` + `recipient: 0x2222…` 时 C2 9/0 全绿、C3 14/14 全绿、C1 12/12 全绿——按另一别名付款会付到不同地址/链/资产却三层都放行。现新增 `pickRawWithConflict()`，C2 对三个字段在对应断言上 fail（`c2.pay-to-match` 也拒绝歧义收款方）、C3 在 `c3.accepted-binding` fail（`accepted` 缺失时 fallback option 的歧义也写入诊断）、C1 探针抛 runner error（exit 3）。同值别名按域等价放行：网络按链号比较（`eip155:2368` / `"2368"` / `2368` 同值），地址按 EIP-55 校验和比较（小写与 checksummed 同值）。C3 不再因某个无关 option 存在冲突别名而误判客户端实际选中并正确回显的干净 option。另修复 C3 的 `accepted.network` 漏 `chain` 别名导致合法载荷被误判 fail；`--expected-pay-to` flag 值此前不经校验，非法值污染 `c2.pay-to-match` 报 exit 1（把调用方参数错误归咎于卖家），现 fetch 前校验、非法 exit 3。测试从 263 增至 282，四项修复均做非假绿变异验证（回退 C2 / C3 / runner / flag 校验后分别 3 / 3 / 3 / 2 红）；复审收口再补三项变异：关闭地址归一化 3 红、恢复全 option 拒绝 1 红、关闭 runner 网络归一化 1 红
- **CLI 用法错误退出码与文档对齐**：`docs/CLI.md` 退出码表规定 3 = 运行时错误（含参数非法），1/2 保留给 conformance 结论；但 Commander 默认把未知选项、缺少选项值等用法错误按 exit 1 处理，CI 会把 CLI 拼写错误误判为「卖家 critical 不合规」。现启用 `program.exitOverride()`，把 Commander 的 usage error 统一映射到退出码 3，`--help` / `--version` 仍保持 0，真实 conformance 失败仍为 1。`test/cli-usage-exit.test.ts` 新增 5 个用例（三个 verify 命令的未知选项、缺少选项值、help 守卫），回退 `exitOverride` 后 4 红 1 绿；测试从 258 个增至 263 个，全量自检绿
- **金额别名冲突 fail-closed（跨 C1 / C2 / C3）**：新增共享 `AMOUNT_ALIASES` 常量（`maxAmountRequired` 优先）与 `pickStringWithConflict()`。此前 C2 / C1 探针读 `maxAmountRequired`、C3 读 `amount`，同一份报价同时带两个不同金额时 C2 报 `1`、C3 报 `1000000`、三者零 fail 全绿（实测 10⁶ 倍超付/少付风险）。现在多个别名值不同即判失败：C2 `c2.amount` fail、C3 binding 失败、C1 探针抛 runner error（退出码 3）。值相同（含数字与字符串同值）不误判。三处别名顺序统一，防止再次漂移；同步修正 `docs/CHECKS.md` 中写反的别名顺序
- **C4 / C5 输入改为一次性快照**：`snapshotObservation` / `snapshotAttempt` 用 `readOnce()` 在一次读取中同时取得「是否自有属性」与「值」，所有判定只消费快照。此前 `validObservation` 不查自有属性（原型链字段可让 12/12 全绿），`validAttempt` 在校验期与判定期重复读同一字段（getter 换值可把真实二次扣款判成 `no-rebill` pass）。现在必需字段必须为自有属性、可选状态字段拒绝继承的非 undefined 值，且每个字段只读一次
- **来源独立性：loopback 主机名归一化**：`sameOrigin` 原先只认 `localhost` / `127.0.0.1` / `::1` 四个字符串，`localhost.`、`127/8` 任意地址、`0.0.0.0`、`::`、`::ffff:*` 会被当成不同 origin，卖家可用这些写法把自回显清单标成 `well-known` 并拿到 12/12 全绿。现统一归一化后判断，测试覆盖八种 loopback 写法与三类不同 origin
- 测试从 250 个增至 258 个：新增金额冲突（C2 / C3 / C1 各一）、金额一致别名、C4 原型继承拒绝、C5 getter 换值、loopback 归一化与不同 origin 共 8 条；四项修复均做非假绿变异验证（关闭对应防护后测试变红）
- **C1 清单解析 + 真实 HTTP 探针执行层**（`src/manifest.ts` + `src/probes/manifest.ts`）：`x402conf verify-manifest` 从本地 `--manifest` 或不同 origin 的 `--manifest-url`（路径须严格为 `/.well-known/x402`）读清单，对每个声明 path 发真实 `GET`，从实际 402 响应的 `PAYMENT-REQUIRED` 生成 `ObservedEntry`，再交给 C1 判定层比对网络 / 收款方 / 资产 / 金额。支持 JSON 与受限 YAML（BOM、行尾注释、无缩进序列；拒绝锚点、fragment、network-path reference）；金额必须是带引号的原子单位整数字符串，JSON number / YAML 裸数字拒绝。路径必须留在 `--base-url` 的 origin 内；非 402 / 无头响应用固定占位值触发 `c1.challenge-shape` 明确失败并级联 skip；头存在但不可解码 / 缺支付字段 / unsafe number 是 runner 错误（退出码 3）
- **C1 来源独立性与 fail-closed**：本地文件标 `static-file`；远程清单只有路径为 `/.well-known/x402` 且 origin 不同（localhost / 127.0.0.1 / `[::1]` 视为同机）才标 `well-known`；其余标 `unknown`。`--source` 只能确认 runner 判定，不能把 `unknown` 升级为独立来源。`source=unknown` 或「0 pass 且只有 skip」时退出码 3，不能把全 skip 报告当通过；位置参数显式拒绝
- **CLI `verify-manifest` 契约**：`--manifest` / `--manifest-url` 二选一必填、`--base-url` 必填、`--timeout`、`--source`、`--json`；JSON 报告附 `manifest.entries`（解析后的声明）与 `manifest.probes`（真实响应 path / status / 解出的挑战字段），可独立复核。实测良性清单 12/12 exit 0，金额从 `1000` 改为 `2000` 的负对照 11/1 exit 1（`c1.amount-match` 报 declared 2000, observed 1000）
- **C1 runner 两轮独立对抗复审**：修复 13 项构造输入可复现的问题，包括路径逃逸 base origin 造成假 12/12 PASS 与 SSRF、全 skip 仍 exit 0、顶层 network 遮蔽支付选项 network、`String()` 把数组强转成合法字段、占位值制造假 mismatch 与空洞通过、YAML 裸数字金额被接受、金额别名优先级与 C2 相反、loopback origin 绕过、非 `/.well-known/x402` 误标 well-known、BOM 解析失败、unsafe number 被误报为缺字段等；每项均有回归测试
- **非假绿验证**：临时移除路径逃逸防护或 `c1.challenge-shape` 失败后的级联 skip，同一套测试中 2 个用例变红，恢复后全绿。测试从 222 个增至 250 个（`test/manifest-runner.test.ts` 新增 28 个）
- **C5 探针执行层**（`src/probes/replay.ts` + `src/sandbox/replay-seller.ts` + `src/sandbox/mock-services.ts`）：`x402conf verify-replay` 启动独立 mock upstream / facilitator / **cache** 与有状态的合成 seller，按 `nonceReplay` / `idempotencyKey` / `nonceReuse` 三场景各发两次真实 HTTP 请求。`settled` / `upstreamCalled` / `cacheHit` 只从三个 mock 的请求日志生成；seller 自报的 `x-c5-cache-claim` 只作证据，不参与判定
- **矛盾观测的显式规范化**：判定层拒绝 `cacheHit && (settled || upstreamCalled)` 作为输入。runner 遇到「缓存命中但仍结算/转发」时保留原始冲突到 `sandbox.contradictions`，把观测规范化为 `cacheHit: false`，让 `cached` / `no-rebill` / `no-forward` 照常失败，而不是整组场景被判非法后全部 skip
- **七种可注入重放缺陷**：`nonce-rebill`、`idem-no-cache`、`idem-cached-rebill`、`nonce-reuse-bypass`、`bad-receipt`、`forged-claim`、`first-not-settled`（另有良性 `none`）。三场景在 seller 内各自隔离重放状态，调换顺序不影响判定；`idem-no-cache` 自报命中却从不查缓存，`idem-cached-rebill` 命中仍结算，`forged-claim` 给出合法-looking 收据却零 `/settle`，`first-not-settled` 既不结算也不给收据
- **CLI `verify-replay` 子命令**：`--defect` / `--timeout` / `--json`，退出码沿用 0/1/2/3 契约；位置参数明确拒绝，避免与 C4 相同的 Commander 静默降级
- **C4 探针执行层**（`src/probes/settlement-order.ts` + `src/sandbox/`）：`x402conf verify` 启动独立的 mock upstream、mock facilitator 与内置合成 seller，顺序执行四个探针；`upstreamCalled` / `settled` 只从两个 mock 的请求日志生成，seller 自报的 `PAYMENT-RESPONSE` 只进入收据校验。JSON 报告附 `sandbox.captures` 原始日志与 `sandbox.observations`，可独立复核观测来源
- **六种可注入缺陷**：`--defect free-access | forged-signature | charge-on-error | skip-settlement | bad-receipt | forged-claim`。每种只改一处时序决策，测试断言各自必须失败的 `c4.*` 断言，证明检查器不是空跑。`forged-claim` 是信任边界反证：合法-looking 收据 + 零 `/settle` 调用，`receipt` 通过而 `settled` 失败
- **CLI `verify` 子命令**：`--defect` / `--timeout` / `--json`，退出码沿用 0/1/2/3 契约；位置参数被明确拒绝（Commander 默认会静默丢弃，实测 `verify free-access` 曾退化成 `none` 并给出全绿，已加回归测试）
- 测试从 184 个增至 202 个（`test/settlement-order-runner.test.ts` 新增 18 个：七种模式、mock 日志归属、信任边界对照、参数 fail-closed、四个 CLI 契约用例）；C5 runner 再增至 222 个（`test/replay-runner.test.ts` 新增 20 个：八种模式、场景顺序隔离、缓存自报反证、矛盾规范化、mock 日志归属、参数 fail-closed、四个 CLI 契约用例）
- **C4 判定层**（`src/checks/c4-settlement-order.ts`）：`checkSettlementOrder({ observations })`，12 条 `c4.*` 断言，按四个探针观测判定结算时序——无签名返回 402 且不转发不结算、错误签名返回 402 且不转发不结算、上游 4xx/5xx 不结算、上游 2xx 必须结算并返回 200 与含合法 tx hash 的 `PAYMENT-RESPONSE`。每条断言对应一个真实亏损场景，映射见 `docs/CHECKS.md`
- **收据校验**：`PAYMENT-RESPONSE` 经 `decodeHeaderValue` 解码，接受顶层或 `receipt` / `settlement` 嵌套下的 `txHash` / `transactionHash` / `tx` / `hash`，要求 `/^0x[0-9a-fA-F]{64}$/`；空对象、占位字符串、格式错误一律 critical 失败，不 skip
- **fail-closed 输入校验**：探针缺失、重复、字段类型非法（含 `settled: "false"` 字符串、越界状态码）→ `c4.probes` 失败，其余 11 条全部 skip；上游失败探针未触达上游时 `no-settle` skip（不是 pass）；无签名/错误签名探针即使被转发，其 `no-settle` 仍照常判定
- 测试从 100 个增至 124 个（`test/c4-settlement-order.test.ts` 新增 24 个：正例 1、时序与收据反例 13、skip 与输入边界 10）
- 定稿前对抗性审查（均由构造输入实测复现并加回归测试）：

  - `upstreamError` 探针返回 2xx/3xx 时曾把 `no-settle` 判为 pass（失败场景根本没构造出来，绿色结论是空洞的），现要求 4xx/5xx 前置
  - 非字符串 `PAYMENT-RESPONSE` 头值会让 `raw.trim()` 抛异常而非给出结论，现改为输入校验失败
  - 矛盾观测曾给出绿灯：`settled:false, settlementStatus:200`（声称没结算却有扣款状态）、`settled:true, settlementStatus:500`（结算失败却声称成功）、`upstreamCalled:false, upstreamStatus:200`（声称没转发却拿到上游状态）。现 `c4.probes` 校验布尔量与配套状态码的一致性，矛盾输入整体失败
  - 收据别名容忍与 parse.ts 对齐：空串跳过、只读自有属性（防原型污染）、`receipt` / `settlement` 两个包装独立解析；非空但格式错误的 hash 仍是明确失败，不被后续别名掩盖
  - 上游返回 2xx/3xx 时的 skip 原因文本原写「upstream was never called」，与事实相反，现报告实际 called/status

### Fixed

- **C7 链上 `authorizationState(authorizer, nonce)` 核验与 `c7.nonce` 断言**：此前 C7 只核对 `eth_getTransactionReceipt` 与 ERC-20 `Transfer` 日志，`docs/CHECKS.md` 也明确把「nonce 是否已在链上被消费」列为不检查项。这不足以证明 facilitator 用的是**本次签名的 EIP-3009 授权**：它可以从另一个资金池转出同样金额，而我们的授权仍未被消费、可被重放。只读复现：合成卖家的链上 Transfer 四项全匹配、但 `authorizationState` 返回 `false` 时，`check <url> --pay` 仍 exit 0。现新增独立 `c7.nonce` critical 断言（C7 7→8 条）：在收据与 Transfer 核验通过后，向报价资产合约发 `eth_call` 查询 `authorizationState(payer, nonce)` 的 ABI 编码；`decodeAuthorizationState()` 只接受规范 ABI bool（32 字节且仅 `0x00..00` / `0x00..01`），非规范 word、短 hex、RPC error、HTTP 非 2xx 全部 fail-closed；`c7.chain` 失败或 skip 时 `c7.nonce` 级联 skip，`c7.secrecy` 仍在级联外照常判定；`--no-chain-verify` 或无 RPC 时 CLI 仍退出 3，绝不把 skip 写成已验证；`authorizationState` 观察写入 `live` JSON 报告。同步更新 `docs/CHECKS.md` / `CLI.md` / `ARCHITECTURE.md` / `EVIDENCE.md` / `LIMITATIONS.md` / `README.md`。测试 438→455（+17）；五项非等价变异反证（nonce 恒 pass / 非规范 bool 当 true / 写死零 nonce / 收据失败仍查状态 / 移除 chain 失败级联）分别使 3 / 3 / 2 / 1 / 4 个用例变红，恢复后字节一致且全量绿。**本仓库仍无 live 记录**
- **C7 多 payable options 歧义 fail-closed**：`c7.quote` 的契约要求「唯一、可支付的报价」，但 `readQuote()` 在多个合法选项存在时静默取 `clean[0]`。只读复现：挑战同时广告两个都合法的 `accepts`（`payTo=0x2222… / amount=1000` 与 `payTo=0x3333… / amount=2000`）时返回 `ok=true` 并选第一个，存在按非预期收款方或金额签名的风险。现对多个 clean option 比较安全字段 `chainId` / `asset` / `payTo` / `amount` / `domainName` / `domainVersion` / `timeoutSeconds`，任何一项不同即拒绝报价并列出冲突字段；等价选项（仅别名或非安全元数据不同）仍放行。新增 8 个回归测试覆盖六个安全字段分别冲突、等价多选项放行，以及冲突时不提交任何请求；变异反证：移除歧义守卫后 7 个用例变红，恢复后全绿。测试 430→438，`docs/CHECKS.md` 同步

### 边界说明

此处描述的是最初的判定层。后续已补上 sandbox runner，`x402conf verify` 可以端到端跑通四探针；但**只测内置合成卖家**，不连真实 facilitator、不发真实交易、不产生 live 证据。把服务端自报头部当观测仍会使结论可被伪造，runner 用独立 mock 日志规避这一点。见 `docs/LIMITATIONS.md` 与 `docs/ARCHITECTURE.md`。

- **C5 判定层**（`src/checks/c5-replay-idempotency.ts`）：`checkReplayIdempotency({ scenarios })`，13 条 `c5.*` 断言，按三场景的两尝试观测判定重复扣款——同签名换键重放、同键重试、同 nonce 重新签名。三个场景各有 `first-settled` 前置：首次没结算时「未二次扣款」是空洞的，不能算通过
- **C5 fail-closed 输入校验**：`settled` / `upstreamCalled` / `cacheHit` 与配套状态码必须自洽；`cacheHit` 同时 `settled` 或转发上游的观测判为输入矛盾（不是 verdict）；必需字段只读自有属性，防止原型污染供给扣款判定；两个合法可为 `undefined` 的状态字段允许键缺失，使观测经 JSON 往返后仍有效
- 测试从 124 个增至 155 个（`test/c5-replay-idempotency.test.ts` 新增 31 个）

### 边界说明

C5 现已补上 sandbox runner 与 `verify-replay` 子命令，三场景的 `settled` / `cacheHit` / `upstreamCalled` 观测来自独立 mock 日志。但被测对象仍是内置合成卖家：重新签名用本地标记模拟，不读链上 `authorizationState`，不连真实服务，不产生 live 证据。链上核验仍属未来 live runner。见 `docs/LIMITATIONS.md`。

- **C1 判定层**（`src/checks/c1-manifest.ts`）：`checkManifestConsistency({ source, manifest, observed })`，12 条 `c1.*` 断言，比较清单声明与实测 402 挑战的路径覆盖、网络、收款方、资产与原子单位金额。`source` 为 `challenge-echo`（清单由挑战反推）明确失败，`unknown` 只能 skip——清单与实测同源时比对是同义反复，不能算通过
- **C1 输入安全**：所有字段只读一次并快照为普通对象；原型继承字段拒绝；访问器换值不能制造空洞通过；抛出的值（包括自身字符串化也抛的值）转为 `c1.input=fail` + 其余 skip，不向调用方抛异常
- 测试从 155 个增至 184 个（`test/c1-manifest.test.ts` 新增 29 个）
- 规格见 `docs/CHECKS.md`；三轮独立对抗复审后无真实剩余缺陷

### 边界说明

以上是**判定层**的范围，不涉及原始清单文本与 HTTP：这些能力现由本版本新增的 `src/manifest.ts` / `src/probes/manifest.ts` 与 `verify-manifest` CLI 提供（见本文件 Added 开头）。即使有了 runner，C1 仍不验证清单签名，不发付款、不结算、不读链，不构成 live 证据；来源独立性只来自 runner 提供的标记。

### Planned

- 把 C4 / C5 runner 从内置 sandbox 扩展到真实服务（需要等价遥测）；C1 接经过签名的真实清单源（C7 的链上 `authorizationState` 核验已实现，见上文 Fixed）
- `docs/EVIDENCE.md` 首条真实 live 记录（需 funded testnet 私钥 + 真实 x402 服务 + 区块浏览器链接；`--pay` 代码已就绪）
- `--reporter=junit` / `--reporter=sarif` 与退出码在 CI 模板中的示例（视需求）

## [0.2.0] - 2026-11-18

第二个可运行版本：补上「客户签出来的付款能不能结算」这一半判定。仍然不发交易、不连 RPC。当前定稿包含 100 个自动化测试；C3 与下方定稿前加固均落在 `85061d1`，未单独发布补丁版本。

### Added

- **C3 检查器**（`src/checks/c3-authorization.ts`）：14 条断言，覆盖挑战可用性、载荷结构、`accepted` 与报价绑定、收款方与金额绑定、地址合理性、EIP-712 域可推导性、有效期窗口、剩余可重放时间、签名长度与 `v` 规范性、低 s、以及 EIP-3009 签名可恢复性。每条断言都对应 `@x402/evm` 中 facilitator 的一个真实拒绝码，映射表见 `docs/CHECKS.md`
- **失败归因**：恢复失败时自动尝试 `version` ∈ {挑战值, "1", "2"} × `chainId` ∈ {挑战值, 2366, 2368} 的组合，直接报告「它其实是用 `version="2"` 签的」这类结论，而不是只给出一个不匹配的地址
- **`src/eip712.ts`**：显式实现 EIP-712 域分隔符、`TransferWithAuthorization` 结构散列、EIP-3009 摘要，以及不归一化的 65 字节签名解析（含 `v ∈ {27,28}` 与低 s 判定）
- **`authorize` 命令**：`--payment-signature <value|@path>`、`--challenge <path>`（离线模式）、`--now`（按指定时刻评估窗口）、`--min-validity`、`--max-window`
- **`examples/mock-payer.ts`**：对示例卖家的挑战真实签名并输出 `PAYMENT-SIGNATURE`，用于端到端演示（公开测试私钥，不连链）
- **`src/checks/parse.ts`**：C2 与 C3 共用的字段别名读取，替代两份各自维护的实现
- **`chainIdFromNetworkField`**：把 `eip155:2368` / `2368` / `"2368"` 统一转成数字 chainId 的唯一入口
- 测试从 30 个增至 100 个（C3 新增 39 个、EIP-712 16 个、定稿前对抗性审查追加 15 个）

### Changed

- `authorize` 的载荷结构按 SDK 实际的 v2 schema 校验：`{ x402Version, accepted, payload: { authorization, signature } }`。`accepted` 缺失判 critical —— v2 schema 要求它存在，且 facilitator 会解引用 `payload.accepted.network`
- 有效期判定对齐参考实现：`validBefore >= now + 6`，而不是 `> now`
- `c3.window-span` 统计的是「从当前时刻起还剩多少可重放时间」（`validBefore - now`），不是 `validBefore - validAfter`。参考客户端固定发 `validAfter: "0"`，用差值会得到约 1.7e9 秒，没有任何判别力
- JSON 输出字段：`url` → `target`，并新增 `command`。两个命令共用同一份结构
- `examples/mock-seller.ts` 改为真实 v2 形状（`resource` 在顶层，`amount` / `maxTimeoutSeconds` / `extra` 在选项内），`extra.name` 改成 `"Demo USD"` 以免被误认为真实代币的域
- 配置口径：`KITE_FACILITATOR_URL` 和 `KITE_ASSET_ADDRESS` 如实标注为 C4 预留；`KITE_RPC_URL` 在 `networks` 命令里显示为当前网络的 rpc 覆盖值，本版本不发起链上调用

### 定稿前对抗性审查

以下问题均在 `0.2.0` 定稿前用构造输入**实测复现**并修复，不是静态猜测；修复已包含在 `85061d1` 与 `0.2.0` 中。

#### Security

- **ERC-6492 fail-open**：一个 65 字节垃圾签名，只要末尾 32 字节等于 ERC-6492 magic，就会让 `c3.signature-format` / `c3.signature-low-s` / `c3.signature-recovery` 三条断言全部 `skip`，`0 failed`、退出码 `0`。现在除 magic 尾缀外还要求 `parseErc6492Signature` 能解出非零 factory 与非空 calldata；伪造签名落回 `parseSignature65` 并判 critical 失败。
- **`authorize` 缺少链绑定**：挑战是 `eip155:2366`、`--network testnet` 时，`c3.domain-config` 仍可用挑战自述的 chainId 组域并让恢复通过，报告却写着 `eip155:2368`。现在 domain 必须同时匹配 `--network`，否则 critical 失败且不跑恢复。

#### Fixed

- **金额被静默取整**：`amount: 9007199254740993`（JSON 数字）在 `JSON.parse` 后变成 `9007199254740992`，C2 曾报 `pass` 并输出错误金额。`Number.isSafeInteger` 守门，超限字段改为明确失败并要求十进制字符串；chainId 与 `maxTimeoutSeconds` 同样处理。
- **多选项误判**：客户端合法选择 `accepts[1]` 时，C3 拿它与 `accepts[0]` 比对并判 critical 失败。现在按 `payload.accepted` 选出匹配选项；与所有选项都不匹配时判「过期或外来报价」。
- **自转付款误判**：`from === to` 被判 critical，但 facilitator 并不拒绝这种付款，违反「不发明规则」原则。降为 warning，并明确标注为工程建议；零地址仍为 critical。
- **库入口参数**：`checkAuthorization` 对非法 `expectedNetwork` / `NaN` / 负数现在在入口抛 `TypeError`，而不是在断言中途崩溃。
- 独立审查追加修复（均由构造输入复现）：

  - `c2.asset` 在选项缺少 `asset` 时只报 `skip warning`，退出码仍可为 0；缺资产意味着客户端无法构造 `verifyingContract`，改为 critical fail
  - `c3.accepted-binding` 在挑战与载荷两侧都没有 `network` 时，`null === null` 被当成一致而判 pass；现在两侧任一为空即记差异
  - `network: ""` 会经 `??` 遮住后面有效的 `chainId` 别名，导致合法链被判错；新增 `pickRaw` 跳过空字符串
  - `expectedNetwork` 用 `in` 判断，`"toString"` / `"constructor"` 等 `Object.prototype` 继承键能通过校验并让后续比较失真；改为 `Object.hasOwn`，并在 `matchNetwork`、`checkChallenge`、`checkAuthorization` 与 CLI 四处统一拦截

- 测试 85 → 100（新增 15 个回归用例；最终 `0.2.0` 为 100）

### Notes

- C3 的「通过」只证明载荷与挑战自洽。`nonce` 是否已用、余额是否够、代币是否支持 EIP-3009、挑战的 `name`/`version` 是否与链上一致，都需要 RPC，属 C4/C5 范围
- 对 ERC-6492 包裹签名（智能合约钱包）判 `skip` 而不是 `pass`：恢复内层签名需要账户实现，本版本不建模

## [0.1.0] - 2026-11-16

首个可运行版本。范围刻意收窄到「一条 URL 的 402 挑战是否合规」，先把判定链路做扎实。

### Added

- **C2 检查器**：402 挑战结构 10 条断言（状态码、头存在、可解码、v2、exact、网络、资产、收款地址、金额、收款方一致性）
- **CLI**：`check`（人类可读 / `--json`）、`networks`、`decode`
- **配置层**：环境变量 zod 校验，地址格式与私钥格式非法时启动即失败；所有配置项均可选
- **网络常量**：Kite mainnet 2366 / testnet 2368，CAIP-2 归一化；未确证端点保留为 `null` 并标记 `verified=false`
- **通信层**：`PAYMENT-REQUIRED` 头的 base64 / base64url / 百分号编码 / 裸 JSON 解码，畸形输入 fail-closed
- **退出码契约**：0 通过 / 1 critical 失败 / 2 warning 失败 / 3 运行时错误
- **示例卖家** `examples/mock-seller.ts`：正常与坏样本两种模式，用于本地演示，不含真实资金
- **测试**：3 个文件 30 个用例（C2 17、wire 8、networks 5）
- **CI**：`npm ci → typecheck → test → build → CLI smoke`
- **文档**：README、ARCHITECTURE、CLI、CHECKS、TESTING、LIMITATIONS、EVIDENCE、SUBMISSION、CONTRIBUTING

### Known limitations

- C1、C3、C4、C5 未实现，报告不对其给出结论
- 无 live 模式：私钥配置项已预留，但 `0.1.0` 中没有任何代码读取它
- mainnet 的 RPC 与区块浏览器地址未确证，需通过配置提供
- 输出仅到 stdout，尚不支持写入文件或 JUnit
