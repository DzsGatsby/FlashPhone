# 在 Flash 中使用 DeepSeek Flash 通话总结

Android 端进入 **设置 → 通话总结 → 使用 DeepSeek Flash**。已配置官方 DeepSeek 连接时，Flash 只改变通话总结的模型，不改聊天模型或通话语音；否则在此界面存入自己的 DeepSeek API Key，再保存并选中模型。已有的“自动总结新通话”开关继续生效。如关闭，仍可在本机通话记录里手动生成。

使用 [DeepSeek 官方 Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/) 的 HTTPS 地址和当前模型 ID `deepseek-flash`。DeepSeek 的[更新记录](https://api-docs.deepseek.com/updates/)说明 V4 Flash 已由 V4.1 Flash 替代。官方旧 ID 会映射到新 ID；不重写自建或第三方代理的模型名称。

每次生成使用一个有时限的 JSON 文本请求，关闭思考，不带工具，只发送已保存的转写片段及本次任务交代。API Key 加密保存在设备中；不会发给远程电话代理或写入通话结果。使用此模型仍需手机能访问 DeepSeek 服务并具备有效 Key、权限和余额；未配置或请求失败时不会把转写发送给其他总结模型，也不会影响通话。

远程通话的真实结束状态和转写优先回传。自动总结稍后完成时单独回传，保留原转写的行号及逐字证据，区分要点、已确认、后续事项、未知事项。生成不可用或失败时没有虚构的总结。运营商确认电话结束不表示事情办成；使用方应核对总结引用的转写内容和对方是否实际确认目标。

更新 Android 前，先升级远程控制面的 `summary_ready` 支持；现有常规通话、录音回传和实时语音接口不因 DeepSeek 设置而改变。
