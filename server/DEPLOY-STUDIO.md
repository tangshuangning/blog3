# Chegada 比赛管理 — 部署与验收

当前代码基于 tangshuangning/blog3 的 main 9cecbbc72586e8598bd3ec1eb5db60887f5910d7。没有引入新的 Workers 绑定或外部依赖。新增表位于现有 COMMUNITY_STORE 的 records Durable Object。无需删除/重建数据库。原有 A+B、NOIP 模板赛与提交记录不迁移。

## 发布前测试

在源码目录执行：
- `node tests/studio.test.mjs` （Node 24 或支持 node:sqlite 的版本）
- `python3 tests/studio_bridge_test.py`
- `npm ci && npx wrangler deploy --dry-run` （需网络和 npm 依赖）
本地测试不是生产 Hydro 的真实试判验收。

## 评测机（阿里云 Ubuntu）

先查看现有 Hydro 的监听端口、运行用户、CLI 实际路径和当前 Caddy 配置。不要把环境变量值打印或复制到聊天、仓库。服务文件基于之前配置的 `/root/hydro-setup/blog3-secrets.env`，它必须含有现有 `HYDRO_TOKEN`、`HYDRO_RECEIPT_KEY`；若 Worker 使用非 system 域，还须设置相同的 `HYDRO_DOMAIN`。如 Hydro 的本机 HTTP 端口不是 8888，修改 unit 中 STUDIO_HYDRO_LOCAL。若 CLI 不在默认 PATH，设置 STUDIO_HYDRO_BIN 为实际绝对路径。

待核对后，从源码目录将两个 server 文件安装：
```sh
install -d -m 0700 /opt/blog3-studio /var/lib/blog3-studio
install -m 0700 server/studio_bridge.py /opt/blog3-studio/studio_bridge.py
install -m 0644 server/blog3-studio.service /etc/systemd/system/blog3-studio.service
systemctl daemon-reload
systemctl enable --now blog3-studio
systemctl status blog3-studio --no-pager
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18764/studio/v1/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/files
```
未签名请求预期 401。服务只监听 127.0.0.1，不应增加 ECS 公网端口、关闭防火墙或暴露 Hydro 后台。
服务需要与原 Hydro CLI 同样的访问权限。不要复制密钥到代码。

在 **实际** 已有 judge.chegada.top 的 Caddy HTTPS site block 内，保留原来的提交和记录规则，添加路由：
```caddy
handle /studio/v1/* {
    reverse_proxy 127.0.0.1:18764
}
```
必须位于现有兜底 403/404 handle 前（若配置使用 route，按其实际顺序）。如已有仅允许固定题号的受认证提交规则，则仅扩展同一规则的题号匹配，增加 `BST[A-F0-9]{32}R[1-9][0-9]{0,9}`，保留原 bearer 授权及原有记录规则。
先备份实际 Caddyfile，使用 caddy validate 对实际配置进行校验，确认成功再优雅 reload。若现有规则不匹配，停止，不应盲目替换 Caddyfile。验证外部 /studio/v1/... 无签名请求也是 401；原有 P1001 的提交和记录继续正常。

## GitHub / Cloudflare

将 src/problem-studio.js、src/community.js、src/contests.js、src/index.js 及 server/、tests/ 下新增文件作为一个原子提交发布到 blog3/main，确认 Cloudflare Git 构建成功、域名仍绑定原生产 Worker。不要把密钥、测试数据、题面草稿或服务器日志推送到公开 GitHub。不要重置 KV 或 DO。
数据库仅新增 studio_drafts、studio_bank 两张表。

## 真实验收

1. 根管理员进入 /contest-management，建一个独立私有草稿；指定比赛管理仅访问自身比赛；普通用户直接请求草稿及文件接口应为 403。
2. 创建极小 A+B 测试草稿，题面、两个数据点（30 分和 70 分）、标程，保存。上传 ZIP，检查自动配对；重新上传后需要重新同步。
3. 同步到 Hydro 等待 ready。确认对应真实 BST... 题目为 hidden，数据和 config 已导入。评测正确标程 100 分，错误程序部分得分符合分值。试判不写公开记录或排名。
4. 由站主发布临时独立题仅在明确用于正式测试时操作（会进入主题库）；如果不需要公开测试题，应在本地/预览环境验证发布。比赛草稿的任务附加不影响原任务；普通用户开赛前无法读取，赛后才允许公开主题库。
5. 检查 A+B 的历史记录、NOIP 43 题列表与排行榜、普通页面性能。所有线上验收通过后才宣称已上线。

## 有意限制

- ZIP 只接受数据文件，忽略包内 config，使用网页生成的独立/捆绑配置；每次 ZIP 替换整套测试数据，单次 32 MiB、题目解包共 128 MiB、200 个测试点。
- 已附加到比赛或发布到主题库的评测版本锁定，以保护历史成绩。已有比赛题可改标题/题面；未由新工作台导入的旧测试数据不做自动接管。
- 标准程序在 Hydro 沙箱评测，不能在桥接服务执行。发布前必须 100 分。
- 通过 HMAC 签名（复用 Worker 已有 receipt key，独立消息格式）验证桥接请求。拒绝 ZIP 路径穿越、符号链接、文件过大；桥接只允许固定 Hydro CLI 导入操作。每个版本的 Hydro ID 唯一；失败时保存新版本后再导入。
- 若需要超过这些限制或既有旧题测试数据也要在线修改，应另行扩展，不宜直接覆盖已有评测记录。
