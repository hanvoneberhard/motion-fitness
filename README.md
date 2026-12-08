# 动刻 MOVE · GitHub Pages 网站

> 在线地址：https://hanvoneberhard.github.io/motion-fitness/
>
> 仓库：https://github.com/hanvoneberhard/motion-fitness

这是与 APK 共用核心代码的静态网站版，可直接部署到 GitHub Pages，也可以安装为 PWA（添加到手机主屏幕）。

网站为纯静态文件，没有后端中转。AI 对话和联网搜索由浏览器直接请求你填写的 DeepSeek 接口；DeepSeek 官方接口已支持 CORS，因此不需要代理。自定义接口需要允许跨域（CORS）并使用 HTTPS。

## 功能

- 每日训练计划、本周计划、动作勾选、训练计时。
- 训练模式支持**休息倒计时进行中页面**：完成一项后自动进入倒计时，可暂停、继续、+15 秒或跳过。
- 身体状态评估、身体档案编辑与重排计划。
- 使用自己的 DeepSeek API Key 对话；结构化计划更新。
- 联网搜索（自动 / 开启 / 关闭），来源列表附在回答下方。
- **自动刷新**：AI 设置中可选关闭 / 1 / 5 / 15 / 30 分钟；前台按间隔软刷新，切回页面时若已超时也会刷新，不打断输入、对话或训练计时。
- 计划页与首次引导中的「完善计划」按钮会打开身体档案，保存后重排本周计划。
- 数据、计划和 API Key 保存在当前浏览器 localStorage。
- PWA：支持添加到主屏幕，外壳离线缓存。

## 部署到 GitHub Pages

### 方式 A：网页上传

1. 在 GitHub 新建仓库，例如 `motion-fitness`。
2. 把本目录**全部文件**上传到仓库根目录（包括 `.nojekyll`）。
3. 打开仓库 `Settings → Pages`。
4. Source 选择 `Deploy from a branch`，Branch 选择 `main`，目录选 `/ (root)`，保存。
5. 等待 Actions/部署完成，访问：
   `https://<你的用户名>.github.io/motion-fitness/`

### 方式 B：Git 命令行

```bash
cd motion-fitness-web
git init
git add .
git commit -m "deploy motion fitness"
git branch -M main
git remote add origin https://github.com/<你的用户名>/motion-fitness.git
git push -u origin main
```

然后在仓库 `Settings → Pages` 选择 `main` / `root`。

### 方式 C：GitHub CLI

```bash
gh auth login
gh repo create motion-fitness --public --source=. --remote=origin --push
```

之后在 Pages 设置中选择 `main` / `root`。

## 配置 API

1. 打开网站，进入底部「教练」。
2. 填写自己的 DeepSeek API Key，默认接口 `https://api.deepseek.com`，模型 `deepseek-chat`。
3. 可点「高级设置」修改 Base URL、模型，或测试连接。
4. 联网搜索使用同一个 Key 和同一个 Base URL 的 Search API；如果该 Key 没有搜索权限，搜索会提示失败，但普通对话仍然可用。

> 网站没有内置公共 Key，也不经过本项目服务器。Key 存储在浏览器 localStorage，请使用单独创建的、限定额度的 Key；不要在公共电脑上保存。

## 本地预览

因为使用了 Service Worker 和相对路径，建议用本地 HTTP 服务而不是直接双击打开：

```bash
python -m http.server 8080
# 打开 http://127.0.0.1:8080/
```

本地 HTTP 下 Service Worker 不注册（仅 HTTPS），其他功能正常；API 请求仍然需要 HTTPS 接口。

## 注意

- 自定义 API 接口必须支持 CORS，否则浏览器会拒绝跨域请求。
- 修改静态文件后请更新 `sw.js` 中的 `CACHE` 版本，避免用户看到旧缓存。
- 本项目只提供前端，不托管、不代理、不存储任何 API Key 或对话内容。
