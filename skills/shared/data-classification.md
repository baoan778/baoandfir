# 数据分类与脱敏

分析结果使用稳定的 `data_type`，原始字段名另存为 `field_name`。没有足够值形态或上下文时使用 `unknown_identifier` 或 `suspected_sensitive`，不得仅凭 `id`、`key`、`value` 等通用名称确认类别。

| data_type | 常见线索 | 确认条件 | 默认展示 |
|---|---|---|---|
| `device_identifier` | imei、imsi、android_id、oaid、idfa、serial | 字段语义与值形态或动态来源一致 | 前后各保留少量字符 |
| `account_identifier` | uid、user_id、account、phone、email | 业务上下文明确指向账号或联系方式 | 哈希或局部掩码 |
| `location` | latitude、longitude、gps、location | 成对坐标、地址或动态定位来源 | 降精度或摘要 |
| `network_identifier` | ip、mac、ssid、bssid | 字段和值形态一致 | 局部掩码 |
| `authentication_secret` | token、session、cookie、password、secret | 用途或上下文表明用于认证 | 仅类型、长度和哈希 |
| `cryptographic_material` | key、iv、nonce、certificate、private_key | 算法上下文或 Hook 能力确认 | 仅长度、算法和哈希 |
| `personal_content` | contact、message、photo、audio、clipboard | 内容或动态来源明确 | 类型、数量和摘要 |
| `behavioral_data` | search、click、activity、usage | 事件语义和用户/设备行为相关 | 摘要 |
| `unknown_identifier` | id、uuid、guid、key | 只有名称或格式，业务语义不足 | 脱敏值形态 |
| `suspected_sensitive` | 非标准字段但疑似包含敏感内容 | 只有部分上下文或模型推断 | 不展示原值 |

每个分类输出 `classification_status=confirmed|suspected|unknown`、依据和来源。`confirmed` 至少需要字段语义加值形态，或字段语义加动态/源码来源关联；否则降级。不得在分析摘要中复制完整 token、密码、Key、证书私钥或个人内容。需要比对时保存长度、格式、不可逆哈希或受控原文引用。
