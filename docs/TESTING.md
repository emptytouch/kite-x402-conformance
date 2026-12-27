# 测试、构建与排障

## 测试命令

```bash
npm test           # vitest run，单次执行（CI 用这个）
npm run test:watch # 监听模式，本地开发用
npm run typecheck  # tsc --noEmit，严格模式
npm run build      # 产出 dist/
npm run check      # 上面三步串起来，提交前必跑
```

当前基线：**24 个测试文件 / 498 个用例全绿**（`typecheck` 无输出即通过）。其中 C1 判定层 31 个、C2 挑战结构 28 个、C3 授权 54 个、C4 判定层 25 个、C5 判定层 34 个、C4 sandbox runner 与 CLI 契约 19 个、C5 sandbox runner 与 CLI 契约 21 个、C1 清单解析 / HTTP 探针 runner 与 CLI 契约 41 个、CLI 用法错误退出码与参数校验 7 个、JUnit reporter 23 个、SARIF reporter 13 个、报告层跨格式一致性 9 个、C6 判定层 23 个、C6 runner 与 CLI 契约 12 个、C8 判定层 11 个、C8 RPC 探针 11 个、**C7 判定层 26 个、C7 runner 与 `--pay` CLI 契约 60 个**、EIP-712 16 个、EIP-712 签名边界参考模型 6 个、网络 9 个、wire 8 个、**wire 独立参考模型 5 个、共享 payload 别名与快照参考模型 6 个**。

## 覆盖场景

| 测试文件 | 覆盖点 |
|---|---|
| `test/c2-challenge.test.ts`（28） | 完整合规载荷全过；非 402；缺头；头不可解码；非 v2；网络错误；数字 chainId；地址非法；收款方不一致；未配置收款方时 skip；金额 `0` / `12.5` / `-5` / `1e6` 四种非法；`amount` 别名；`accepts` 为对象；无支付选项；**金额别名冲突 fail-closed、同值别名放行、payTo/asset/network 冲突 fail-closed、地址大小写与 CAIP-2/裸链号等价放行** |
| `test/wire.test.ts`（8） | base64 往返；裸 JSON；base64url；百分号编码；垃圾输入 fail-closed；空值；header 名大小写 |
| `test/wire-reference-model.test.ts`（5） | 独立参考模型（手写 base64/base64url/percent 编解码与候选集合，不调用生产解码函数推导期望值）：7 种载荷 × 6 种编码形式一致、11 种畸形/空值 fail-closed、首候选顺序优先、header 名大小写无关且保留首次匹配、`encodeHeaderValue` 往返 |
| `test/networks.test.ts`（9） | 链 id 常量；未确证网络不伪造端点；CAIP-2 / 数字 / 字符串归一化；跨网络拒绝；缺失值 fail-closed |
| `test/c3-authorization.test.ts`（54） | 完整载荷 14 条全过；挑战缺失/不可解码/无选项；载荷缺失/不可解码；v1 载荷拒绝；`accepted` 缺失与漂移；收款方与金额不符；零地址与自转；`extra` 缺失；窗口未开始/即将过期/恰好 6 秒/倒置/按注入时刻评估；`maxTimeoutSeconds` 告警与覆盖；v=0/1；高 s；ERC-6492 skip；内容不符；域版本与 chainId 归因；字段别名与多问题上报；**金额/payTo/asset/network 冲突 fail-closed、地址大小写与 CAIP-2/裸链号等价放行、无关歧义 option 不连累干净付款、`accepted` 缺失时 fallback 歧义写入诊断** |
| `test/eip712.test.ts`（16） | 域分隔符与摘要对齐 viem；固定黄金值；只改 version/chainId/name 时摘要变化；结构散列逐字段敏感；签名恢复；v=0/1 与高 s 判定；长度/非 hex/越界 v 拒绝 |
| `test/eip712-signature-boundary-reference.test.ts`（6） | 独立参考模型验证 `parseSignature65()` 的 secp256k1 r/s 范围、canonical v、low-s 与可锻性边界，不调用生产解析函数推导期望值 |
| `test/c4-settlement-order.test.ts`（25） | 四探针全合规 12 条全过；无签名被转发/被结算；错误签名被转发/被结算/返回非 402；上游 4xx/5xx 结算（核心亏损场景）；上游 2xx/3xx 冒充失败探针时 no-settle 必须 skip 而非空绿；上游 2xx 未结算；收据缺失或返回非 200；tx hash 顶层与嵌套别名、大小写、坏 hash/占位/不可解码 fail-closed；空串别名与坏包装不遮蔽合法 hash、原型键不生效；矛盾布尔量/状态码整体拒绝；非字符串头值不崩溃；探针缺失/重复/字段非法；上游未触达的 skip 级联；skip 不被误报为 pass；**观测字段来自原型时 `c4.probes` 必须 fail** |
| `test/settlement-order-runner.test.ts`（19） | 真实 HTTP 起三个本地服务跑四探针；良性模式 12/12 且观测值来自 mock 日志；六种缺陷模式各自的失败断言精确匹配；带 query 的 `/settle?...` 仍算真实结算（`charge-on-error` 端到端反证）；C4 / C5 共用 `isSettlePath`；`forged-claim` 与 `none` 收据相同但结算判定相反（信任边界反证）；captures 不跨探针重复；非法 defect / timeout；`isSandboxDefect` 拒绝继承键；CLI 位置参数假绿回归、`--defect` 退出码与 JSON |
| `test/c5-replay-idempotency.test.ts`（34） | 三场景正例 14/14；同签名换键重放、同键重试、同 nonce 重签各自的二次结算/拒绝/转发断言（含 nonce 重签被拒却仍转发上游的 no-forward 缺口）；`first-settled` 前置与 `same-result` 收据对照；原型继承字段拒绝；**getter 换值时每个字段只读一次（校验与判定共享快照）**；skip 级联与输入矛盾 |
| `test/replay-runner.test.ts`（21） | 真实 HTTP 起四个本地服务跑三场景×两次尝试；良性 14/14 且观测只来自 mock 日志；八种缺陷各自失败项精确匹配；场景顺序隔离（首次不被其他场景签名污染）；`idem-no-cache` 自报命中但 cache 日志无 `GET` 的反证；`idem-cached-rebill` 矛盾规范化 + `sandbox.contradictions` 原始证据；`forged-claim` 与 `first-not-settled` 收据行为对照；captures 按场景与尝试归属；非法 defect / timeout（含溢出上界）；`isC5Defect` 拒绝继承键；CLI 位置参数假绿回归、`--defect` 退出码与 JSON |
| `test/c6-facilitator-errors.test.ts`（23） | 402/5xx 两种策略下的 13 断言；六种非法状态值各自拒绝；上游被转发 / 被迫结算分别只影响对应场景；一次性快照拒绝 getter 换值与原型继承；未知策略在边界抛错；所有断言 id 稳定 |
| `test/facilitator-errors-runner.test.ts`（12） | 真实 HTTP 四场景 × 两策略，良性 13/13；观测只来自 mock 日志；`forward-on-verify-error` / `settle-on-error` / `wrong-status` 三种缺陷精确失败对应断言；参数 fail-closed；CLI JSON / 退出码 / JUnit |
| `test/c8-doctor.test.ts`（11） | 测试网通过、mainnet 端点标 warning；无 RPC / RPC 不可达 / 非法 chainId 的 fail-closed 与 skip 级联；资产字节码有/无/未配置；私钥值不进入任何 detail；可选项不误报 pass |
| `test/doctor-runner.test.ts`（11） | 注入 fetcher 验证 JSON-RPC 解析与 eth_getCode 参数；RPC error / HTML / HTTP 失败 / 非安全整数 chainId 全部拒绝；缺 RPC 不发请求；URL 覆盖不改配置；超时 fail-closed |
| `test/c7-live-payment.test.ts`（26） | 正例 7/0/0；C2 critical / 缺键阻断且后续 skip；歧义报价 / C3 失败 / 非 2xx / 缺收据 / success=false / 非法 txHash 的级联失败；链上失败为 critical；disabled / no-rpc 只 skip；密钥泄漏 fail；警告级 C3 不阻断；**空 / 全 skip / 关键 skip 的 C3 结果不放行**；非法输入抛错 |
| `test/pay-runner.test.ts`（60） | 报价解析正例、金额别名冲突、unsafe number、零金额 / 错链 / 短超时 / 错收款方、多选项中挑干净项；本地 C3 自校验 14/14；`PAYMENT-RESPONSE` 嵌套 txHash、缺 success 标志与失败形态；链上收据的 `transactionHash` / `to` / `blockNumber` 强绑定、Transfer 四项匹配与 status / RPC error fail-closed；`authorizationState` 的 `eth_call` 固定在收据区块（非 `latest`）与非法区块标签拒绝；端到端注入 fetcher 的良性、无链核验、构造失败、C3 抛错、二次 402、传输失败、preflight 阻断、机密不落报告；CLI `--pay` 缺键 exit 3、本地回环良性 exit 0、`--no-chain-verify` exit 3、`KITE_RPC_URL` 生效、错链 RPC、非 http RPC URL、`authorize` critical skip 的 exit 3、负对照 exit 1 |
| `test/junit-report.test.ts`（23） | 五个 XML 实体与 XML 1.0 非法控制字符转义；恶意 detail 不能注入假 testcase；target / notes 转义；pass/fail/skip 三种元素映射、warning 不降级为 skip；计数一致；空报告与 time 属性边界；CLI `--reporter junit` 良性 12/0 exit 0、缺陷 1 failure exit 0→1、未知 reporter / 与 `--json` 冲突 exit 3 且无报告、`--json` 别名仍工作、notes 进 `system-out` |
| `test/sarif-report.test.ts`（13） | SARIF 2.1.0 `$schema` / `version` / `runs[0].tool.driver.rules` 结构；规则去重与 `pass` 不生成 finding；`skip` 进 `run.properties.skippedChecks` 而非当作通过；`critical` → `error`、`warning` → `warning` 映射；`durationMs` 非法值省略、notes 与 summary 保留；C0 控制字符 / 孤立 surrogate / U+FFFE 清洗且有效代理对保留；CLI 五个判定命令共享 `--reporter sarif`、未知 reporter 与 `--json` 冲突 exit 3 |
| `test/reporter-consistency.test.ts`（9） | 共享 `sanitizeReportText` 在 SARIF / JUnit / 包根导出一致；恶意 id / title / detail / notes / target 下的非法 Unicode 与 XML 字符清洗、有效代理对保留；清洗后 id 碰撞不产生重复 `driver.rules`，所有 `ruleId` 与 `skippedChecks[].id` 可解析；37 条确定性结果矩阵跨 SARIF / JUnit 计数一致；`critical` / `warning` 映射与 skip 不降级为 pass；`verify --defect free-access` 在 terminal / json / junit / sarif 四种 reporter 下退出码与失败断言 id 完全一致 |
| `test/manifest-runner.test.ts`（41） | JSON / YAML / YAML BOM 清单解析；JSON number 与 YAML 裸数字金额拒绝；前导零与路径逃逸 / fragment / network-path reference 拒绝；UTF-8 BOM、行尾注释、无缩进序列接受；注入 fetcher 做真实 402 响应 → `ObservedEntry` 生成；network 从支付选项读取而非顶层冲突值；**金额/payTo/asset/network 别名冲突 → runner 错误、同值别名、地址大小写与 CAIP-2/裸链号等价放行**；unsafe number 诊断；非 402 / 无头响应的占位值触发 `c1.challenge-shape` 失败与级联 skip；头存在但不可解码 → runner 错误；来源判定（`static-file` / `well-known` / `unknown`）；**loopback 八种写法归一化为同机、三类不同 origin 不误判**；CLI 位置参数拒绝、来源互斥、parse failure 与全 skip 退出码 3 |
| `test/parse-alias-reference-model.test.ts`（6） | 独立参考模型（自有属性读取、别名顺序、unsafe integer、地址与网络等价，不调用生产 reader 推导期望值）：4 种子 × 60 步确定性语料共 240 条覆盖 `pickString` / `pickStringWithConflict` / `pickRaw` / `pickRawWithConflict` / `unsafeIntegerFields`；规范别名顺序、等价放行与歧义 fail-closed；`asRecord` 保留为 type guard 而 `ownValue` 拒绝继承字段；`snapshotOwnRecord` 一次性复制到 null-prototype 且 getter 只读一次；嵌套 `pickRecord` / `pickPaymentOptions` 每个对象恰好读一次；污染 `Object.prototype` 后 C2 精确 5 项 fail、`readQuote()` 拒绝报价 |

**未覆盖**：真实 Kite 网络上的结算、真实 facilitator、真实资金。`--pay` 的自动化测试确实走了签名 → 提交 → 收据 → 链上核验的完整代码路径，但 HTTP 与 JSON-RPC 全部用注入 fetcher 或 `127.0.0.1` 临时端口的合成服务，私钥是公开的 Hardhat 测试键（零余额），tx hash 与区块号来自 mock RPC；测试不访问外网。链上收据核验的**逻辑**被覆盖（transactionHash / to / status / blockNumber、Transfer 四项、收据区块的 authorizationState、RPC error 全部 fail-closed），但没有被真实链上交易验证过。手工对本机合成卖家发真实 HTTP 的演示见 `docs/EVIDENCE.md`；那仍不是 live 记录。

**非假绿验证**：在临时副本上做变异测试（改动后跑同一套测试，不碰工作树）——移除 C5 矛盾规范化、移除 seller 重放守卫、恢复 facilitator 单一合法签名、关闭 CLI 位置参数拒绝、去掉矛盾注入、把场景状态改回全局共享，每种变异都有对应测试变红，恢复后全绿。其中「场景状态改回全局共享」来自独立复审发现的真实缺陷：原实现的三场景共用一份签名集合，正确性依赖 `SCENARIO_PLAN` 的顺序，调换顺序会让后续场景的首次尝试被误判为重放并返回 402；现按场景隔离并有顺序独立性回归测试。C1 runner 另有两项变异反证：临时移除清单路径的 `//` / `/\` 逃逸防护，或移除 `c1.challenge-shape` 失败后的级联 skip，同一套测试中 2 个用例变红，恢复后全绿。前者对应「路径逃逸 base origin 造成假 12/12 PASS 并可能打到外部主机」，后者对应「占位值造成误导性 mismatch 或空洞通过」。

本轮金额/快照/来源修复同样做了四项变异反证：① `pickStringWithConflict` 改为永不报冲突 → C2/C3/C1 三条冲突测试同时变红；② C5 判定期改回读取原始对象（而非快照）→ getter 换值测试变红；③ C4 全部自有属性检查关闭 → 原型继承测试变红；④ loopback 归一化回退为字符串集合 → 八种写法测试变红。每次变异只改一个防护点，恢复后全绿。

复审收口又做了三项变异反证：① `normaliseAddress()` 强制返回 `undefined`（回退为原始字符串比较）→ C2 / C3 / C1 三处大小写别名等价用例同时变红；② C3 恢复「任一 option 冲突即整体失败」→「无关歧义 option 不连累干净付款」用例变红；③ C1 runner 的 network 别名读取去掉链号归一化 →「CAIP-2 与裸链号等价」用例变红。三项均只回退一个防护点，恢复后 282/282 全绿。

独立对抗复审 + 一己复现又确认两个 fail-open，各做变异反证：

- **C1 多链声明静默忽略**：清单同一 path 声明 2366 + 2368、服务只返回 2368，`compareValues` 观测驱动，两条 2368 观测都匹配 2368 声明，虚假的 2366 从未比对 → 12/12 全绿、exit 0。修复为 `c1.network-match` 增加反向覆盖检查（双方都有该 path 时，声明的每条链都必须被观测到）。临时移除该检查 → 判定层 2 个 + runner 1 个用例变红，恢复后全绿。path 完全没被探测仍归 `c1.no-ghost`，不重复报错。
- **C5 nonce 重签被拒却仍转发**：`nonceReuse` 场景原本只有 first-settled / no-rebill / rejected，缺 no-forward；重签 nonce 返回 402、不结算、却转发上游时 13/13 全绿。新增 `c5.nonce-reuse.no-forward` 与 seller 缺陷 `nonce-reuse-forward` 做端到端反证。临时移除该断言 → 8 个用例变红（含判定层正例、JSON round-trip、良性 runner、CLI 退出码、两种重签缺陷），恢复后全绿。

测试从 282 增至 289（C1 判定层 +2 / C1 runner +2 / C5 判定层 +2 / C5 runner +1）。

C4 自审另确认一个 fail-open：C5 已把 `/settle?...` 当真实结算，C4 却精确匹配 `/settle`，而 mock 日志记录的是含 query 的原始 URL。把 `charge-on-error` 缺陷改为发 `/settle?source=charge-on-error` 后，卖家在 503 时确实结算，C4 的 `failedIds` 却为空、12/12 全绿、exit 0。现抽出共享 `isSettlePath()` 供两个探针使用，`charge-on-error` 保留带 query 的 settle 作端到端反证；C4 回退精确匹配 → `a query-suffixed settle call is still a real settlement` 变红，恢复后 C4/C5 探针 40/40、全量 290/290。测试从 289 增至 290（C4 runner +1）。

JUnit reporter 的非假绿验证：把 `emit()` 改成「只要 reporter=junit 就返回 0」，`a real defect reports one failure and still exits 1` 立即变红（期望 1 实得 0），恢复后 20/20。输出另用 Python `xml.etree.ElementTree` 实际解析：良性 `tests=12 failures=0 cases=12` exit 0，`bad-receipt` `failures=1` 且 `<failure type=critical>` exit 1。测试从 290 增至 310（新增 `test/junit-report.test.ts` 20 个）。

C6 / C8 的非假绿验证：① 把 C6 判定层的 `no-forward` 分支改成恒假 → 判定层与 runner 共 4 个用例变红，恢复后 35/35；② 把 C8 的私钥项改成把值写进 detail → `a private key is never written into any result detail` 变红，恢复后 22/22。测试 310→367（C6 35 个、C8 22 个）。C8 的 RPC 探针全部注入 fetcher，测试不访问外网；CLI 实测不可达 RPC 返回 exit 1、`chain-id` skip，非法地址 `--asset-address` 返回 exit 3。

C7 的非假绿验证（在仓库外的临时副本上改一处、跑同一套测试、不动工作树）：① 把 `withSecrecy` 改成恒 pass → 2 个用例变红；② 把链上失败分支改成恒 pass → 1 红；③ 去掉 tx hash 格式正则 → 1 红；④ 去掉报价金额别名冲突检查 → 2 红；⑤ 跳过链上 `Transfer` 日志匹配 → 1 红；⑥ 去掉 CLI `--pay` 缺私钥前置校验 → 1 红。六项分别只改一个防护点，恢复后全绿。两轮独立复审又发现并修复八个真实缺口（空 / 全 skip C3 放行、缺显式 success 标志、C3 抛错仍提交、忽略 `KITE_RPC_URL`、链上 skip 仍 exit 0、RPC chainId 未校验、`authorize` critical skip 仍 exit 0、非 http RPC URL 未前置校验），每项也做变异反证：恢复空 C3 放行 → 1 红、恢复无 success 标志放行 → 1 红、恢复忽略 `KITE_RPC_URL` → 1 红、恢复链上 skip 仍 exit 0 → 1 红、去掉 RPC chainId 校验 → 1 红、恢复 `authorize` critical skip 仍 exit 0 → 1 红、去掉非 http RPC URL 前置校验 → 1 红。十三项变异全部只改一个防护点，恢复后 418/418 全绿。测试 367→418（C7 判定层 21 个、runner 与 CLI 30 个）。

SARIF reporter 的非假绿验证：在临时副本上做五项非等价变异，分别把 `level` 反转（critical→warning）、丢弃 `skippedChecks`、关闭 C0 控制字符清洗、关闭孤立 surrogate 清洗、移除 CLI 的 `sarif` 分支，同一套测试中分别有 3 / 2 / 2 / 1 / 6 个用例变红，恢复后 `src/report/sarif.ts` 与 `src/cli.ts` 字节一致且全量 468/468 通过。测试 455→468（新增 `test/sarif-report.test.ts` 13 个）。

C7 链上证据绑定与报告层一致性的非假绿验证（9 项非等价变异，恢复后 `src/live/pay.ts` / `src/report/sanitize.ts` / `src/report/sarif.ts` / `src/report/junit.ts` 字节一致且全量 487/487 通过）：① 关闭 `receipt.transactionHash` 绑定 → 2 红；② 关闭 `receipt.to` 绑定 → 1 红；③ 关闭 `blockNumber` 存在性校验 → 1 红；④ `authorizationState` 改回 `latest` 查询 → 2 红；⑤ 去掉区块号规范化（前导零 / 大写 `0X` 归一）→ 1 红；⑥ SARIF `driver.rules` 改用未清洗 `result.id` 作去重键 → 1 红；⑦ 关闭 C0 控制字符清洗 → 2 红；⑧ 关闭孤立 surrogate 修复 → 2 红；⑨ 关闭 JUnit `&` 转义 → 1 红。测试 468→487（C7 runner +10、报告层一致性 +9）。

共享 payload 快照与 wire 独立参考模型的非假绿验证（9 项非等价变异，恢复后 `src/checks/parse.ts` 与 `src/wire.ts` 字节一致且全量 498/498 通过）：① `ownValue` 回退 `record[key]` → 1 红；② `snapshotOwnRecord` 直接返回原对象（去掉 null-prototype 快照边界）→ 2 红；③ `unsafeIntegerFields` 漏掉 unsafe 整数（只查非有限数）→ 2 红；④ `pickPaymentOptions` 改回 `asRecord`（不快照 option）→ 1 红；⑤ 去掉 percent 解码 → 2 红；⑥ 去掉全部 base64/base64url 解码 → 2 红；⑦ `findHeader` 改为大小写敏感 → 1 红；⑧ 两处别名冲突检测改为忽略 → 2 红；⑨ 两处别名归一化改为原始文本比较 → 2 红。测试 487→498（新增 2 个参考模型文件共 11 个用例）。

修复 A 的独立复审又发现一个由修复引入的**误判回归**：runner 原只用 `pickPaymentOption` 取挑战的第一个 `accepts`，一个真正多链的服务（挑战同时广告 2368 + 2366）只会产出 2368 一条观测，反向检查于是把 2366 当成「从未观测的虚假链」误判 critical fail。现 runner 改为对**每个 `accepts` 选项**各产出一条观测（每个 option 独立做别名冲突与 unsafe number 检查），非法多链声明仍被反向检查抓到，合法多链不再误判。变异反证：把 runner 改回只取首选项 →「observes every advertised option」用例变红，恢复后全绿。

## 干净环境复现

CI 在 `ubuntu-latest` + Node 22 上只做四件事：`npm ci` → `typecheck` → `test` → `build`，最后加一个 `node dist/cli.js --version` 冒烟。步骤与本地完全一致，不依赖任何本机状态。

本地复现干净环境：

```bash
rm -rf node_modules dist
npm ci
npm run check
```

## 构建与发布

```bash
npm run build            # dist/（含 .d.ts 与 sourcemap）
npm pack --dry-run       # 先看清单，确认不含 .env / 密钥 / 测试产物
npm publish --access public
```

发布检查清单：

- [ ] `npm run check` 全绿
- [ ] `CHANGELOG.md` 已写本次版本
- [ ] `npm pack --dry-run` 输出里只有 `dist/`、文档、`LICENSE`、`.env.example`
- [ ] `git status` 干净，`git log` 作者为本人账号
- [ ] 打 tag 后再发布，tag 与 `package.json` 版本一致

## 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| `x402conf: command not found` | 未安装或未 `npm link` | 用 `node dist/cli.js …` 或 `npx tsx src/cli.ts …` |
| 退出码 `3`，提示 `request failed` | 目标不可达 / 超时 | 先 `curl -i` 同 URL，确认服务在跑；这不是协议结论 |
| 退出码 `3`，提示 `invalid configuration` | 环境变量格式错误（如地址不是 0x 开头） | 按提示改 `.env`；地址必须通过 `isAddress` |
| 退出码 `1`，只有 `c2.header` 红 | 服务返回 402 但没带 `PAYMENT-REQUIRED` | 用 `curl -i` 看响应头；这是被检查方的问题 |
| 退出码 `1`，`c2.network` 红 | 挑战里写错链（如 mainnet 写成 testnet） | 加 `--network` 对齐，或让对方修 |
| `SKIP` 很多 | 前置断言失败导致后续未执行 | 先修第一条 fail，skip 会自然消失 |
| `npm run example` 端口占用 | 8080 已被占用 | `PORT=8090 npm run example`，并按新端口调 `check` |
| Windows 下 `tsx` 报编码错误 | 控制台编码 | 用 `chcp 65001` 或直接在 Git Bash 里跑 |
| `typecheck` 报 `Cannot find module './x.js'` | ESM 下导入必须带 `.js` 扩展名 | 源码内的相对导入一律写 `.js` |

## CI 之外的手工验证

改完 CLI 输出或退出码，建议手工跑一次完整演示（不要只看单测）：

```bash
npm run build
npm run example &                                   # 合成卖家 :8080
node dist/cli.js check http://localhost:8080/v1/echo
DEMO_MODE=broken PORT=8081 npm run example &        # 坏样本 :8081
node dist/cli.js check http://localhost:8081/v1/echo; echo "exit=$?"
```

预期：第一个 `10 passed / exit=0`，第二个 `1 passed, 1 failed / exit=1`。

C1 用同一台合成卖家做黑盒探针（清单是本地文件，不是从卖家响应反推）：

```bash
cat > manifest.json <<'EOF'
{
  "endpoints": [{
    "path": "/v1/echo",
    "network": "eip155:2368",
    "payTo": "0x1234567890123456789012345678901234567890",
    "asset": "0x0f5d2fb29fb7d3cfee444a200298f468908cc942",
    "amount": "1000"
  }]
}
EOF
node dist/cli.js verify-manifest --manifest manifest.json --base-url http://localhost:8080
# 预期 12 passed / exit=0；把 amount 改成 "2000" 后 11 passed, 1 failed / exit=1
```
