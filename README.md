# dsh-session-manager

DeepSeek Harness（DSH）的会话管理增强插件：在侧栏菜单里删除和导出会话，把会话迁移到另一台机器，一键只显示运行中的会话，并在删除工作区时清理它名下的会话。

## 功能

- **删除会话 / 导出会话**：加在侧栏的会话右键菜单里。
- **DeepSeek 格式导出**：导出包采用 DeepSeek 对话导出格式 v3，可直接由 DSH 内置的「设置 → 通用 → 数据管理 → 导入 DeepSeek 会话」导入到另一台机器的 DSH，无需额外的导入插件。
- **只看运行中会话**：侧栏工作区标题旁的额外按钮。第一次点击只显示正在运行的会话及其所在工作区，再点一次恢复显示全部会话。原有的视图选项、添加工作区按钮保持不变。
- **工作区级联清理**：删除工作区时，一并清理该工作区下的会话及其子会话，移除对应的持久化数据、附件引用和运行中实例，不留孤儿会话。

## 安装

要求 DSH 0.3.x、Node.js 20+。把本仓库放到本机插件目录，例如 `~/.dsh/plugins/dsh-session-manager`，然后在 DSH profile 的 `package.json` 里添加依赖：

```jsonc
{
  "dependencies": {
    "dsh-session-manager": "link:C:\\Users\\<你的用户名>\\.dsh\\plugins\\dsh-session-manager"
  }
}
```

安装依赖后，将 `dsh-session-manager` 加入该 profile 的 `dsh.profile.bundles`，重启或重载 DSH。插件分为 host（`index.js`、`lib/`）和 browser（`client.js`）两半，依赖 DSH 自带的会话、工作区、附件和代理服务，不需要额外配置。

## 使用

### 导出与导入

1. 在侧栏右键某个会话，选择「导出会话」。浏览器会下载一个 `.zip` 导出包（`deepseek_data-*.zip`），其中包含：
   - `manifest.json`：DeepSeek 导出格式版本 `3`；
   - `chat_session_index.json`：会话索引；
   - `chat_sessions/<session-id>.json`：转换后的对话内容，包括用户消息、助手回复、思考过程、网页搜索和网页抓取卡片；
   - 该会话引用到的图片附件。
2. 把 `.zip` 复制到目标机器。
3. 在目标机器的 DSH 中打开「设置 → 通用 → 数据管理 → 导入 DeepSeek 会话」，选择该 `.zip` 和目标工作区完成导入。导入由 DSH 内置的 DeepSeek 会话导入器完成，会把对话写入目标工作区的会话列表。

插件本身只负责删除、导出和运行中会话筛选，不再提供自定义的导入菜单或设置页。

注意事项：

- 只导出所选会话本身，不包含子代理会话、旁支会话或回退分支。
- 用户输入、助手文本、思考过程、`web_search` / `web_fetch` 工具结果和图片附件会转换为 DeepSeek 导出格式；其他 DSH 工具调用和非用户上下文消息会被跳过。若会话没有可导出的用户对话，导出会提示错误。
- 导出包不包含模型 API Key、DSH 设置或其他 profile 数据。建议在目标机器上使用支持 DeepSeek 导出格式 v3 的 DSH 版本。
- 导出包是明文 ZIP，请按敏感会话数据妥善保管。

### 只看运行中会话

点击侧栏工作区标题旁的筛选按钮进入「只看运行中」模式；再次点击恢复全部会话。筛选时自动展开包含运行中会话的工作区，切换回全部时还原原来的折叠状态。

### 删除

- 删除会话会结束它正在运行的实例，移除子会话，并从所属工作区解除挂载，然后清理由本插件管理的数据。
- 删除工作区时，插件会找出该工作区挂载的全部会话（含子会话）并按同样流程清理；其他无关工作区不受影响。

## 本地 HTTP 接口

插件宿主半部通过 DSH 连接注册了以下路由（由前端调用，不监听独立端口）：`GET /api/session-manager/ping`、`POST /api/session-manager/export`、`POST /api/session-manager/delete`。请求体为 JSON，大小受限（导出/删除请求 ≤ 64/256 KiB）。DeepSeek 会话导入使用 DSH 自带的 `/api/deepseek-chat-import/archive` 接口。

## 开发与测试

```bash
node --test test/*.test.mjs
```

测试覆盖会话日志路径编码、ZIP 读写与穿越拒绝、zstd 日志解析、DSH 会话到 DeepSeek 导出格式 v3 的转换（思考、网页搜索、网页抓取和图片附件）、空会话拒绝、导出压缩包内容，以及删除运行中会话、工作区级联删除的宿主逻辑。浏览器半部（菜单与筛选按钮）不依赖外部框架，由 `client.js` 在 DSH 页面加载时直接挂载。

## 边界

- 不访问外部网络、不修改 DSH 安装目录。
- 导出包是明文 ZIP，拿到包的人可以读取会话内容，请按敏感数据保管。
- 仅供本机 DSH 使用；工作区级联依赖 DSH 会话与工作区注册接口，DSH 大版本升级后请先跑测试确认兼容。

## License

[MIT](./LICENSE)
