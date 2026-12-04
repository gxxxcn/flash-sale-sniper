# 参考实现：RakSmart 抢购脚本 v2.6 拆解

来源：NodeSeek 帖子 post-1073551-1《别手动抢了，用油猴脚本解放双手》。
脚本是 Tampermonkey userscript，`@match https://billing.raksmart.com/*`，`@run-at document-start`，`@grant none`。
目标页是 billing.raksmart.com/ec/price 促销页，后端是 rak-ec-service.raksmart.com/store（Medusa 架构套 WHMCS）。

## 链路总览

用户从 CPS 分享链接进入促销页，URL 带 pid、sample_id、activity_id、cps_share_id。
页面自己会发身份、模板和价格请求。脚本在 document-start 挂钩子把这些响应截下来复用，再直接调下单接口高频重试。
命中后调结算接口生成订单和账单，跳到账单页等用户付款。

## 接口清单

身份接口是 GET /store/customers/me，返回 customer.id。拿不到时读 Cookie WHMCSCustomerID 兜底，值形如 cus_xxx。

商品模板是 POST /store/products/template/whmcs/{pid}，请求体 { sample_id}。
返回 product.id，以及 configoption 数组和 customfield 数组。
configoption 每项有 id、type 和 options.option 数组，每项有 id、name、hidden。
customfield 里按名字找内网字段（private_network / intranet / 内网）和安全组字段（security group）。

价格接口是 POST /store/custom/price/get-product-price，请求体是
{ product_id, billingcycle, activity_id, price_list_id: '', quantity, language, configoptions, sample_id}。
返回 price_list_id、unit_price、original_price、discounted_price、discount_totle、use_discount_ids 数组、activity_validate { status, msg}。
注意下单根本不需要 price_list_id，页面自己的请求里它就是空串。价格只用来显示和拿优惠券，放后台跑，不挡抢购。

购物车预热是 POST /store/custom/cart/active，请求体 {}，返回 cart.id。纯后台跑，不挡主流程。

下单接口是 POST /store/custom/cart/add-order，请求体见下节。成功返回 cart.id，就是命中。

结算接口是 POST /store/custom/whmcs-cart/checkout-cart，请求体是
{ cart_id, customer_id, discount_ids, consume_point: 0, notes, agree_terms: true, consume_voucher_ids: [], contact_id: 0}。
200 返回 whmcs_order.data { orderid, invoiceid}，202 表示下单成功去账单列表付款。

## 下单请求体

默认格式（页面原始格式，抓包逐字节一致）：
domain 是主机名，rootpw 是 root 密码，pid 是 URL 里的 pid 字符串，product_id 是模板拿到的商品 ID，
billingcycle 是 'One Time/Monthly'，quantity 是数量，activity_id 是 URL 里的活动 ID，price_list_id 是空串，
configoptions_data 是配置项映射表，customfields_data 是 { 内网字段 ID: 'on', 安全组字段 ID: 'on'}，
sample_id 是 URL 里的 sample_id，aff_id 是 0，aff_rtype 是空串，language 按 URL lang 参数（cn 对应 chinese-cn，否则 english），
group_id 是空串，notes 是备注，agree_terms 是 1，customer_id 是客户 ID。

备用格式（兼容格式）：billingcycle 改成 'monthly'，price_list_id 改成预检拿到的 state 值。
服务端回 unknown 或 missing required fields 时自动切换格式，未识别错误连发两次也切换。

## 登录链路

POST billing.raksmart.com/whmcs/medusa-login.php，表单 username 和 password，redirect manual。
302 到 /store/oauth，再到 billing /whmcs/oauth/authorize.php，再 302 到 /store/oauth/callback?code=...，这里下发 connect.sid。
最后调 /customers/me 验证，最多 3 轮，每轮最多 4 次验证，间隔 900ms 起步。
401 后的重登退避是 0、5 秒、15 秒、60 秒、180 秒五档，按失败次数取。

## 上下文与配置

URL 参数 pid、sample_id、activity_id、cps_share_id 读进 ctx，写进 sessionStorage。
URL 没有 pid 时用 sessionStorage 里的上次上下文，并警告用户核对。
没有 activity_id 时按模板默认配置尝试，被拒自动换值，并提示从 CPS 分享链接重新进入。

KNOWN_CONFIG 是一张 pid 到配置项值的映射表，抓包自已验证通过的商品。
PROFILES 是 activity_id 到 { label, config} 的映射，不同活动的可售配置不同，混用会被服务端判不在允许范围。
模板默认值取每项第一个 hidden 为 0 的候选，type 为 4 或 5 的数量型取 name 里的数字，否则取候选 id。
合并顺序是模板默认、活动配置档、页面真实用过的配置和已修正值，后者优先。

## 配置自修复

服务端报错原文形如“配置项 31352 的值 346148 不在允许范围内”或“配置项 31352 的值 undefined 不在允许范围内”。
用正则 /配置项\s*(\d+)\s*的值\s*(\S+)\s*不在允许范围/ 提取配置项 ID。
从模板里同一配置项的候选值中按 hidden 排序，换一个没试过的，写回配置映射并触发后台预检。

## 限速与 Cloudflare

默认并发 1，间隔 2500ms，每次加随机抖动（等待时间加 200ms 到等待时间的 30%）。
429 或 1015 是限速，暂停 60 秒乘以 2 的 n 次方（上限 600 秒），间隔倍数翻倍（上限 8 倍）。
十分钟无新增拦截，间隔倍数减半恢复。
1020 或 Access denied 是 WAF 拉黑，直接停，换参数和降频都没用。
403 加 Cloudflare 拦截页（Just a moment、cf-browser-verification、__cf_chl）是人机校验，暂停 90 秒并刷新一次页面重过验证，十分钟内只刷新一次。
连续三次网络错误多等 1.5 秒。

## 结算细节

命中瞬间先把 cartId 写进 localStorage（rk_sniper_pending_cart，6 小时有效），刷新或崩溃都不丢。
结算循环最多 40 次，等待时间是 min(30 秒，3 秒乘以 1.3 的 i 次方)。
200 成功后清掉待结算记录，1.2 秒后跳到 https://billing.raksmart.com/viewinvoice.php?id={invoiceid}。
购物车失效（报错含购物车为空、选项为空、not found、does not exist）时先查 /custom/cart/active，
发现另一个有货的购物车就改用它结算，否则清掉记录回抢购循环。
看门狗每两分钟检查一次，有未结算购物车就自动续结算。页面启动时发现未结算购物车，3 秒后自动续。

## 缓存键

rk_sniper_cfg_v1 是面板配置，rk_sniper_ctx_v1 是上下文（sessionStorage），rk_sniper_customer 是客户 ID。
rk_sniper_pre_{pid}_{sample_id}_{activity_id} 是预检缓存，6 小时有效。
rk_sniper_coupon_{activity_id 或 pid} 是优惠券缓存，48 小时有效。
rk_sniper_pending_cart 是待结算购物车，6 小时有效。

## 站点特性

站点很慢，价格接口一次要 5 到 40 秒，所以脚本处处用页面已有数据和后台请求，绝不让慢接口挡住抢购。
并发 1 就够，多开只会更快被 Cloudflare 限速，限速按账号加 IP 计，换 IP 也没用。
多开浏览器窗口可以上并发，但每个窗口都是独立账号会话才有意义。
