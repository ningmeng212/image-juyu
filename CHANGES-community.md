# 二开变更说明（dsh-image-gen-juyu）

本仓库基于 [shanliuling/dsh-image-gen](https://github.com/shanliuling/dsh-image-gen) v0.14.2（Apache-2.0）二次开发，保留原 LICENSE 与全部版权声明。以下为相对上游的改动：

## 1. 自定义订阅源导入（灵感库）

- 用户可在灵感库点「+ 添加订阅源」，填一个返回灵感快照结构的 JSON 地址，作为新源出现在源标签栏；支持单源刷新/删除、一键刷新全部、导入/导出订阅列表、图片预缓存到本地磁盘缓存，以及错误状态显示。
- `find_inspiration` 工具也能搜索到订阅源的案例。
- 订阅源持久化在 `~/.dsh/plugins/dsh-image-gen/inspiration-subscriptions/` 下（一个订阅源一个快照 JSON + 一个 `subscriptions.json` 元数据列表），每个订阅源使用 `sub-` 前缀的固定 id。

## 2. 灵感库筛选 / 收藏扩展

- 工具栏新增「精选」筛选开关、「导出收藏」按钮（跨所有源导出收藏的 prompt）。
- 按 prompt 中声明的 `--ar` / `aspect_ratio` 自动生成比例筛选下拉。

## 3. 已完成的验证

```
pnpm typecheck    # 通过
pnpm test         # 全部通过
pnpm build        # 产出 lib/
pnpm test:package # 发布检查通过
```
