# 双套间淋浴计量与清洁准备仿真

独立套间 A（旧计量模块 `m1`：16 位累计脉冲、自然回绕、boot 纪元、晚到累计量）
与套间 B（新计量模块 `m2`：带 HMAC 凭据的分段实际用水、支持留存事实重播），
共享一台冷热水台架（总水量 `tankMl`、可用热水 `hotMl`、分段回温曲线 `heatCurve`）。
纯 Node.js 标准库本地仿真，体积 mL、时间为虚拟秒轴，无外部服务、无第三方依赖。

设备资料与合成来件格式见 [设备资料](protocol.md) 与 `data/inputs.json`；
完整车间脚本见 `scenarios/workshop.mjs`，其中包含“上帝视角”真实流水 `truthFlows`
与逐拍编排 `beats`。

## 三种角色都可以实际参与

| 角色 | 入口 | 通道 |
| --- | --- | --- |
| 服务员 / 客舱服务台 | `bin/desk.mjs`（一次性命令或无参数 REPL）、浏览器仪表盘 `public/` | HTTP `/api/*` |
| 清洁终端 | `bin/clean-terminal.mjs` | HTTP `/api/cleanings/*` |
| 计量/设备控制器（门磁、旧/新水表、热水控制器） | `bin/device-sim.mjs` | TCP 带 `\n` 的 JSON 行，容忍半行/多行/分片/重播 |

服务端 `src/server.mjs` 同时提供 HTTP API、静态仪表盘与 TCP 设备接入；
`src/engine.mjs` 是确定性领域内核（可直接被测试调用），`src/metering.mjs` 是回绕/签名/时段相交原语。

## 快速开始

```bash
npm ci --offline --ignore-scripts --no-audit   # 无依赖，仅核对锁文件
npm run build                                   # 语法检查全部脚本
npm test                                        # 17 项 node:test（含端到端演练）
```

启动服务台与设备口（默认 HTTP 18080、TCP 18081，`--port 0` 可随机分配）：

```bash
npm start                       # 然后浏览器打开 http://127.0.0.1:18080
```

另开终端扮演服务员：

```bash
npm run desk -- resources                    # 诚实剩余资源（台架实报锚点 + 计量账 + 差额）
npm run desk -- bookings                      # 预约与用水/证据状态
npm run desk -- plan S52 --suite A --start 345 --end 410 --at 336
npm run desk -- reassign S53 --to B --start 500 --end 540 --at 412 --dry-run
npm run desk -- accept S50 --suite A --start 131 --end 180 --at 120
npm run desk -- start S50 --at 131
npm run desk -- end S50 --at 180
npm run desk -- suspend A --reason 'm1 冲洗中重启' --at 284
npm run desk -- reprepare A --note '通道恢复' --at 335
npm run desk -- resume A --at 335
```

清洁终端：

```bash
npm run clean -- begin CL4 --suite A --cleaner C3 --shift D1 --at 240
npm run clean -- receipt CL4 --cleaner C3 --at 284
npm run clean -- verify CL4 --verifier V7 --shift D2 --at 315   # 四条件全过才完成
npm run clean -- list
```

设备侧（独立验证 TCP 分片接入，回放 `data/inputs.json`）：

```bash
npm run device -- seed data/inputs.json --tcp-port 18081
```

交互式设备端（演练编排使用；stdin 发 JSON 命令 `emit`/`batch`/`replay`）：

```bash
node bin/device-sim.mjs interactive --tcp-port 18081
```

## 一键车间演练

```bash
npm run drill
```

演练器会自行启动服务、以子进程启动设备端与约 40 次服务员/清洁终端 CLI 调用，
按 `scenarios/workshop.mjs` 的虚拟时间轴驱动两个套间各经历
**新用水 → 开关门 → 换客 → 清洁冲洗 → 独立班次核验**，并在结尾执行 34 项核验
（退出码非 0 即有失败）。中文演练记录打印到 stdout，结构化报告写入
`reports/drill-report.json`（已 gitignore）。

演练覆盖的关键判定：

- **新旧回报差异**：旧 `m1` 的 `65480→26` 按 16 位回绕 + seq 解出 82 脉冲=820mL；
  新 boot `p5` 首条读数 15 只登记基线、绝不与旧 boot 末值作差；
  晚到的 p4 seq14（测量于 189s、284s 才到达）按**测量区间**归属 S50，
  不因到达时 CL4 正在冲洗而记给清洁；新 `m2` 分段带 HMAC 凭据，
  重播按 `meter/boot/seq` 幂等去重，篡改金额被拒。
- **诚实资源**：剩余水量以热水/台架控制器实报液位为锚，计量累计与台架消耗的差额
  （终态 100mL，落在旧模块重启覆盖缺口）显式展示，未知计量绝不按 0 消耗；
  已开始预约保留合同承诺与未确认范围，过期且无门禁/开水证据的 S55 才被取消。
- **热水条件**：加热指令只记录意图；受理/改派的时间线仿真使用控制器实报 `hotMl`
  与回温曲线投影，`Σ最低保障 12400 > 水箱 12100` 的竞争组在 t=10 批量受理被原子拒绝。
- **清洁完成闸门**：实际空置持续 `emptySec`、归属本工单的实测冲洗 ≥ `cleanMinMl`、
  清洁回执、核验人与班次均独立（CL5 提前核验因空置仅 20s 被拒，256s 通过）。
- **故障与恢复**：CL4 冲洗中 m1 重启 → 值班员停用 A → CL4 核验通过 →
  登记实际重新准备且有停用后设备活动 → 恢复受理；S52 因此改排恢复后的 A，
  S53 的改派查询给出 B（余量厚）与 A（须先做 CL7，冲洗挤占后水末余额仅 40mL）的对比结论。

## HTTP API 摘要

- `GET /api/state` 全量快照（套间/预约/工单/资源/计量账/事件）；`GET /api/resources`
- `POST /api/sim/tick {at}` 推进虚拟时钟
- `POST /api/bookings` 办理预约；`POST /api/bookings/:id/accept|start|end|expire|move|reassign`
- `POST /api/bookings/accept-bulk {ids,at}` 竞争组联合评估（失败整体不落库）
- `POST /api/assess`、`GET /api/reassign/:id?to=&start=&end=&at=` 可兑现性/改派可行性
- `POST /api/suites/:id/suspend|reprepare|resume`；`POST /api/plant/command {on,at}`
- `POST /api/cleanings`、`POST /api/cleanings/:id/receipt|verify`
- TCP 行协议记录类型：`door` / `counter` / `segment` / `plant` / `device-event`，
  服务端逐行回 `{"kind":"ack",...}` 或 `{"kind":"error",...}`。

## 固定环境

```bash
docker build -t cabin-shower-slots .
docker run --rm --network none cabin-shower-slots   # 容器内 npm test，仅用回环
```

`npm run inspect -- <本地JSON路径>` 仍可列出同格式资料的来件类型与条数；
原有 `test/fixtures.test.mjs` 与 `test/loopback.test.mjs` 保持有效。
