# 二开变更说明（community edition）

本仓库基于 [shanliuling/dsh-image-gen](https://github.com/shanliuling/dsh-image-gen) v0.14.2（Apache-2.0）二次开发，保留原 LICENSE 与全部版权声明。以下为相对上游的改动：

## 1. 新增第三个灵感数据源：`community-prompts`（社区示例提示词）

- `src/inspiration/data/community-prompts.json`：新增 10 条示例案例（人物肖像 / 风景建筑 / 产品摄影 / 3D 渲染 / 抽象艺术等），含完整 prompt、分类、风格、场景标签。
- `src/inspiration.ts`：新增 `COMMUNITY_SOURCE_ID` 等常量，注册进 `BUNDLED_INSPIRATION_CATALOG`（固定快照，不随 `/refresh` 远程刷新）。
- `src/inspiration-route.ts`：
  - `GET /image/{sourceId}/{caseId}` 白名单加入 `community-prompts`；
  - 新源走本地磁盘服务 `serveLocalImage`（插件内置 `lib/inspiration/images/` 优先，用户可往 `~/.dsh/plugins/dsh-image-gen/images/` 放自己的图），带路径穿越校验、12MB 上限、ETag/304 协商缓存；文件缺失时回退为 SVG 占位图；
  - `/refresh` 后保留 handraw 与 community 两个 pinned 源。
- `src/index.ts`：`find_inspiration` 工具的 `source` 枚举加入 `community-prompts`。

## 2. 真实图片资源与构建链

- `scripts/generate-community-images.mjs`：纯 Node（零原生依赖）生成 10 张 512×512 PNG 缩略图（5 种几何图案 × 不同色相）。
- `scripts/copy-inspiration-images.mjs`：构建后把图片复制到 `lib/inspiration/images/`。
- `package.json`：`build` 脚本接入上述两步；`files` 发布清单加入 `lib/inspiration/images/*.png`。

## 3. 灵感库界面扩展（`src/client/inspiration-view.tsx`）

- **精选筛选**：工具栏新增「精选」开关，只显示 `featured` 案例。
- **比例筛选**：从 prompt 自动解析 `--ar 3:4` / `aspect_ratio` 生成比例下拉（按宽高比排序；无比例数据的源自动隐藏）。
- **收藏导出**：一键把跨所有源的收藏导出为 `dsh-inspiration-favorites-日期.txt`（标题 + 完整 prompt）。
- 中英双语 i18n 补齐，筛选条件联动分页重置。

## 4. 测试

- `tests/inspiration.spec.ts`：源列表断言加入 `community-prompts`；新增社区图片本地服务测试（200 返回图片、零上游请求、路径穿越返回 404）。

## 构建与验证

```
pnpm install
pnpm typecheck   # 通过
pnpm test        # 122 文件 / 1801 测试全部通过
pnpm build       # 产出 lib/ + lib/inspiration/images/（10 PNG）
pnpm test:package # 发布检查 PASS
```
