# 离线筹码称重带工作台

展台把不同颜色的演示筹码分桶，记录进场重量、分桶重量和验秤时的参考读数。一份称重带可以有多个独立分段，柜台可以检查坏段和原件范围，再按某次领取的截止时点核对数量。

使用 Node.js 22 和锁定的开发依赖。运行 `npm test` 执行测试，`npm run acceptance` 复查损坏、补齐及离线领用示例。构建之后用 `npm run sortdesk -- --help` 查看命令。所有物料、时间、秤台与数值均为教学合成数据。

称重带输入 JSON 包含 `desk`、`session`、`serial`、`segments`。同一班次中，录入台和来件序号共同定位原件，完全相同的来件可重传。每段有独立 `id`、`scale`、`channel` 和 `entries`。进场为 `intake`，分桶为 `sorting`，验秤为 `calibration`。每条记录声明 `kind`、`id`、`at`。分桶记录持有进场组 `parent` 和实际 `material`。缺测用 `missing`，不用零代替。示例见 `examples/fixtures.ts`。

SORT 文件用独立摘要保护外目录及各段。目录包含真实的段开始与结束、记录数、通道及大小。有效的整数采用规范的变长表示，长度检查先于正文解码。目录无从核实或整份截断时拒绝读取，目录可靠且单段错误时保留其他段。摘要用于一致性验证，原物归属由受理台核对。

领取请求包括 `session`、`lot`、`request`、`finish`、`maximumAge`、`tolerance`、`minimum`。柜台先在同台同一时段核对适用校准，再检查进出重量及各颜色最低量。报告分别保留缺测、字节损坏、重复、验秤失败和余额问题。 `issue` 只为可交结果生成 HAND 文件，`replay` 无需持有原来那台机器的工作目录。

`audit` 与 `coverage` 用 `session`、`from`、`through` 及可选 `desk` 界定查询窗口。`calibrations` 用 `session`、`lot`、`through`、`ages` 对照多个验秤有效时长。`wave` 按请求顺序装推车，容量不足不占用容量或料组。其输入有 `id`、`session`、`at`、`carts`、`requests`，各推车登记 `name` 和按颜色设定的 `limits`。收件清单 `census` 的 `tapes` 中登记 `desk`、`serial`、`hash` 与 `required`。
