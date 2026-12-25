# 工大 AI 桥

把工大 AI（chat.haut.edu.cn）包装成 OpenAI 兼容接口，自带网页控制台。

> 本项目已转为闭源分发，仓库仅保留下载链接与使用说明。

## 下载（最新版直链）最新版（1.32.0，Windows x64 免安装）

- [haut-ai-bridge-1.32.0-win64.zip](https://github.com/XxxGBRCxxX/haut-ai-bridge/raw/main/versions/haut-ai-bridge-1.32.0-win64.zip)
- 大小：39864663 字节（约 38.0 MB）
- SHA-256：`479df7168ea339578db4db08e47359f303f730901fc6bceb6aa4183c6c0f8d5f`

## 使用

1. 解压整个文件夹到任意目录。
2. 双击 `start.bat`，会自动启动服务并打开浏览器控制台 `http://127.0.0.1:8790/`。
   也可以直接双击 `haut-ai-bridge.exe`，再手动打开上面的网址。
3. 首次使用在控制台用学校统一身份认证登录；凭据与偏好只保存在本机目录。
4. 默认只监听 `127.0.0.1:8790`，可通过环境变量 `PORT` 修改端口。

系统要求：Windows 10/11 x64，无需安装 Node.js。本仓库不公开源代码。
