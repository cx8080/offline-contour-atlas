# 修订追踪（按外审审稿意见 · 2026-12-29）

状态标记：`VERIFIED_DONE` / `TODO_TEXT` / `TODO_ANALYSIS` / `TODO_EXPERIMENT` / `AUTHOR_INPUT_NEEDED` / `NOT_FEASIBLE`

| ID | P级 | 问题 | 位置 | 处理方案 | 完成证据 | 状态 |
|---|---|---|---|---|---|---|
| R1.1 | P0 | 20 m 等高距与 ~65 m DEM 源及实测误差不匹配 | Abstract / 3.1 / 4.4 / 6 / 7 | 不修改数据，降级主张：明确 20 m 为插值显示等高距而非测量级精度；补独立 ASTER 精度并给出等高线垂直误差边界 | `results_exp6_independent_accuracy.json` + 修订文本 | VERIFIED_DONE |
| R1.2 | P0 | "offline/no cloud dependency" 与在线 OSRM/高德冲突 | 4.8 / 6 / 7 | 限定离线范围为渲染与测高；明确路由为可选在线服务、无网时不可用 | 修订文本 | VERIFIED_DONE |
| R1.3 | P0 | 无外部工具对照基线 | 5.4 / 5.7 | 补标准 Leaflet Canvas + 全量解码基线（同一数据、同一 340 步日程） | `results_exp7_leaflet_baseline.json` | VERIFIED_DONE |
| R1.4 | P0 | 数据自相矛盾：Table 3 桌面峰值倒退、5,012 m 异常值缺行、Reduction<1× 未解释、3.86 GB 表述、v34/v35 混用、5 处空表锚点 | 3.1 / 5.1–5.7 / Table 3,5,6 | 逐项核对原始 JSON 重制表格；补入两条 DP-only 行；重命名"顶点比(ref/prod)"；统一 v35；正文加 `[Table X near here]` | exp1/2/3/4/8 原始 JSON + 修订文本 | VERIFIED_DONE |
| R1.5 | P1 | 精度参考源与产品同源（循环论证） | 5.5 / Abstract / 7 | 补 ASTER GDEM 30 m 独立参考 500 点；报告 SRTM–ASTER 参考分歧；说明采样框全为内陆与陆地判定依据 | `results_exp6_independent_accuracy.json` | VERIFIED_DONE |
| R1.6 | P1 | 几何保真同源、只报均值、Hausdorff 402.5 m 未讨论 | 5.6 / Abstract | 明确测的是管线保真不是绝对地形精度；补报完整 12 配置与 Hausdorff/均值双指标；限定"零交叉"在 2 窗口 2 层级 | `results_exp2_geometry.json` + 修订文本 | VERIFIED_DONE |
| R1.7 | P1 | 内存实验仅 2 次、差异 59%、回避延迟与首屏 | 5.7 / 7 | 补 5 次独立 340 步重复 + Mann–Kendall 趋势检验；如实报步时、长任务与 TTFC | `results_exp8_desktop_repeated.json` | VERIFIED_DONE |
| R1.8 | P1 | 163–208 MB 手机结论超出证据（精简版开发遥测） | 5.1 / 7 | 限定为精简版开发遥测；补 lowmem=1 档位桌面受控压测作替代，明确非真机 | `results_exp8_lowmem_repeated.json` | VERIFIED_DONE |
| R1.9 | P1 | Eq.(3)/Algorithm 1、Eq.(8) 与实现不符 | 4.2 / 4.9 | 改写裁剪定义为顶点内/外分段；修 Algorithm 1 首点采样；修正 Eq.(8) 第二项为可见集并显式列出桌面 payload 常驻项 | 修订文本 | VERIFIED_DONE |
| R1.10 | P1 | 制图学质量评价缺位、全球版零量化结果 | 5.3 / 6 | 降级全球版为定性演示；明确未做用户研究与制图可读性评估并列入未来工作 | 修订文本 | VERIFIED_DONE |
| R1.11 | P2 | 标题页含目标刊与 IF/分区 | Title Page | 删除 Target journal 行 | 修订文本 | VERIFIED_DONE |
| R1.12 | P2 | 文献错漏：Bertolotto & Egenhofer 缺失、Goodchild 未引、Zheng 缺文章号 | References / 2.1 | Crossref 核验补齐或删除未引条目 | Crossref API | VERIFIED_DONE |
| R1.13 | P2 | Word 版公式是裸 LaTeX、图注 "three layers" 与 Table 1 四层冲突、Canvas 回退与地图合规未说明 | 3.1 / 4.8 / Fig.1 | 修正图注；补 Canvas 回退坐标转换说明与合规声明；Word 版公式处理 | 修订文本 + docx | VERIFIED_DONE |

## 事实底稿（不可静默改变）
- 产品 DEM 与 20 m 等高线同源：AWS Terrain Tiles / Terrarium（公开 S3，z11 ≈65 m 格网）。
- 独立参考：OpenTopoData `aster30m`（ASTER GDEM 30 m），与 SRTM 雷达源独立。
- 作者：CHEN Xuan，南京水务集团有限公司，ORCID 0009-0003-3409-1764，无基金。
- 所有新数字必须来自 `experiments/results_*.json`，不得手工填入未经运行的数值。

## 结束状态（2026-12-29）
- 全部 P0/P1/P2 条目已落实并可核验：正文 `Transactions_in_GIS_manuscript.md`（v2）、8 组 `experiments/results_exp*.json`、`revision-brief.md`、9 条图注图件、Word 版与投稿包。
- 新实验揭示并保持诚实的两项不利/未闭合结果：内存残余增长趋势（桌面 5/5 显著上升）与峰值堆高于 Leaflet 基线；已在摘要、结果、讨论、结论中如实降级表述。
- 整体就绪度：`ready_to_submit`（仅剩作者自行完成的英语母语终审与投稿前期刊名单核对）。
