app_name = "fengjing_app"
app_title = "Fengjing Business"
app_publisher = "Fengjing E-Commerce"
app_description = "Internal business management app for cross-border e-commerce"
app_email = "1060778506@qq.com"
app_license = "mit"


def run_amazon_orders():
    """Short scheduler entry; Scheduled Job Type.method is limited to 140 chars."""
    from fengjing_app.fengjing_business.doctype.amazon_order_configuration.amazon_order_configuration import (
        run_scheduled_order_sync,
    )

    return run_scheduled_order_sync()


def run_amazon_finances():
    """Short scheduler entry; Scheduled Job Type.method is limited to 140 chars."""
    from fengjing_app.fengjing_business.doctype.amazon_financial_configuration.amazon_financial_configuration import (
        run_scheduled_financial_sync,
    )

    return run_scheduled_financial_sync()


def run_amazon_balances():
    """Amazon余额快照调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_balance_master_configuration.amazon_balance_master_configuration import (
        run_scheduled_balance_sync,
    )

    return run_scheduled_balance_sync()


def run_amazon_advertising():
    """Amazon广告结构与日报调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_advertising_master_configuration.amazon_advertising_master_configuration import (
        run_scheduled_advertising_sync,
    )

    return run_scheduled_advertising_sync()


def run_amazon_rankings():
    """Short scheduler entry; Scheduled Job Type.method is limited to 140 chars."""
    from fengjing_app.fengjing_business.doctype.amazon_ranking_configuration.amazon_ranking_configuration import (
        run_scheduled_ranking_sync,
    )

    return run_scheduled_ranking_sync()


def run_amazon_fba_inventory():
    """Amazon FBA 实时库存快照调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_fba_inventory_configuration.amazon_fba_inventory_configuration import (
        run_scheduled_inventory_sync,
    )

    return run_scheduled_inventory_sync()


def run_amazon_fba_inventory_ledger():
    """Amazon FBA 库存分类账报告调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_fba_inventory_ledger_configuration.amazon_fba_inventory_ledger_configuration import (
        run_scheduled_ledger_sync,
    )

    return run_scheduled_ledger_sync()


def run_amazon_fba_customer_returns():
    """Amazon FBA 客户退货报告调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_fba_customer_return_configuration.amazon_fba_customer_return_configuration import (
        run_scheduled_return_sync,
    )

    return run_scheduled_return_sync()


def run_amazon_fba_fulfilled_shipments():
    """Amazon FBA 已配送货件报告调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_fba_fulfilled_shipment_configuration.amazon_fba_fulfilled_shipment_configuration import (
        run_scheduled_shipment_sync,
    )

    return run_scheduled_shipment_sync()


def run_amazon_fba_customer_shipment_sales():
    """FBA 已完成订单销售报告调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_fba_customer_shipment_sale_configuration.amazon_fba_customer_shipment_sale_configuration import (
        run_scheduled_shipment_sync,
    )

    return run_scheduled_shipment_sync()


def run_amazon_fba_inbound_shipments():
    """Amazon FBA 入库货件调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_fba_inbound_shipment_country_configuration.amazon_fba_inbound_shipment_country_configuration import (
        run_scheduled_inbound_shipment_sync,
    )

    return run_scheduled_inbound_shipment_sync()


def run_amazon_awd_inventory():
    """Amazon AWD 实时库存快照调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_awd_inventory_configuration.amazon_awd_inventory_configuration import (
        run_scheduled_inventory_sync,
    )

    return run_scheduled_inventory_sync()


def run_amazon_awd_inbound_shipments():
    """Amazon AWD 入库货件调度入口。"""
    from fengjing_app.fengjing_business.doctype.amazon_awd_inbound_shipment_country_configuration.amazon_awd_inbound_shipment_country_configuration import (
        run_scheduled_awd_inbound_sync,
    )

    return run_scheduled_awd_inbound_sync()


def run_ozon_orders():
    """Short scheduler entry; Scheduled Job Type.method is limited to 140 chars."""
    from fengjing_app.fengjing_business.doctype.ozon_order_configuration.ozon_order_configuration import (
        run_scheduled_order_sync,
    )

    return run_scheduled_order_sync()


def run_ozon_rankings():
    """Short scheduler entry; Scheduled Job Type.method is limited to 140 chars."""
    from fengjing_app.fengjing_business.doctype.ozon_ranking_configuration.ozon_ranking_configuration import (
        run_scheduled_ranking_sync,
    )

    return run_scheduled_ranking_sync()


def run_ozon_prices():
    """Short scheduler entry; Scheduled Job Type.method is limited to 140 chars."""
    from fengjing_app.fengjing_business.doctype.ozon_price_configuration.ozon_price_configuration import (
        run_scheduled_price_recording,
    )

    return run_scheduled_price_recording()


def run_ozon_finances():
    """Short scheduler entry; Scheduled Job Type.method is limited to 140 chars."""
    from fengjing_app.fengjing_business.doctype.ozon_financial_configuration.ozon_financial_configuration import (
        run_scheduled_financial_sync,
    )

    return run_scheduled_financial_sync()


def run_ozon_settlement_statements():
    """Short scheduler entry for independent Ozon settlement statements."""
    from fengjing_app.fengjing_business.doctype.ozon_settlement_statement_configuration.ozon_settlement_statement_configuration import (
        run_scheduled_statement_sync,
    )

    return run_scheduled_statement_sync()

fixtures = [
    # 第一个：导出计量单位 (UOM)
    {
        "dt": "UOM",
        "filters": [
            ["uom_name", "in", [
                "副", "根", "张", "个", "盒", "瓶", "把", "套", 
                "包", "件", "箱", "条", "打", "组", "卷", "扎", 
                "米", "平方米", "千克", "克", "千个", "万个", 
                "吨", "磅", "盎司", "毫克", "只", "双", "升", 
                "毫升", "立方米", "加仑", "厘米", "毫米", 
                "英寸", "英尺", "平方厘米"
            ]]
        ]
    },

    #这是项目类型
    #{
    #    "dt": "Project Type",
    #    "filters": [
    #        ["name", "in", [
    #            "亚马逊-自营北美(美国、加拿大、墨西哥、巴西)=站点",
    #            "亚马逊-自营欧洲(英国、德国、法国、意大利、西班牙、波兰、荷兰、瑞典、比利时)=站点",
    #            "亚马逊-自营亚太(日本、澳大利亚、新加坡、印度)=站点",
    #            "亚马逊-自营中东(土耳其、阿联酋、沙特、埃及)=站点",
    #            "temu-全托管(全球)=站点"
    #            "tiktok-pop美区(美国)=站点"
    #        ]]
    #    ]
    #},
    #这是 客户
    #{
    #    "dt": "Customer",
    #    "filters": [
    #        ["customer_name", "in", [
    #            "shein-半托管=平台",
    #            "shein-全托管=平台",
    #            "temu-半托管=平台",
    #            "temu-全托管=平台",
    #            "tiktok-pop=平台",
    #            "亚马逊-自营=平台"
    #        ]]
    #    ]
    #},
    #仓库类型
    {"dt": "Warehouse Type", "filters": [["name", "in", ["FBA", "AWD", "FBT", "其它第三方仓库"]]]},
    #字段，自定义字段
    {
        "dt": "Custom Field",
        "filters": [["module", "=", "Fengjing Business"]] 
    },
    {
        "dt": "Custom Field",
        "filters": [["module", "=", "丰境业务APP"]] 
    },
    # 1. 抓取你对系统默认字段的修改（比如：改了标签名、隐藏了字段、设置了默认值）
    {
        "dt": "Property Setter",
        "filters": [["module", "=", "Fengjing Business"]]
    },
    {
        "dt": "Property Setter",
        "filters": [["module", "=", "丰境业务APP"]]
    },
    # Amazon CSV 离线翻译：报表类型和翻译词典跟随 App 导出。
    {
        "dt": "Amazon CSV Report Type"
    },
    {
        "dt": "Amazon CSV Translation Rule"
    },
    # 2. 导出仪表盘配置 (新增：这一步决定了卡片显示在哪个页面)
    #{
    #    "dt": "Dashboard",
    #    "filters": [["module", "=", "Fengjing Business"]]
    #},
    #数字卡
    #{
    #    "dt": "Number Card", 
    #    "filters": [["module", "=", "Fengjing Business"]]
    #},
    # 3. 核心：导出你那 81 行对照表的所有数据
    #"Amazon internal form binding table title",


    # 1. 导出 v3 版本的查询 (注意加了 v3)
    #{
    #    "dt": "Insights Query v3", 
    #    "filters": [["title", "like", "%tabAmazon Rank SKU Log%"]] 
    #},
    
    # 2. 导出 v3 版本的图表
    #{
    #    "dt": "Insights Chart v3", 
    #    "filters": [["title", "like", "亚马逊产品销量排名"]]
    #},
    
    # 3. 导出 v3 版本的仪表盘
    #{
    #    "dt": "Insights Dashboard v3", 
    #    "filters": [["title", "=", "亚马逊产品销量排名-仪表盘"]]
    #},

]
# --- 合并后的标准配置 ---

# 1. 安装 App 后执行（包含翻译和科目同步）
after_install = [
    "fengjing_app.fengjing_business.doctype.fengjing_product_capture_settings.fengjing_product_capture_settings.seed_product_capture_settings",
    "fengjing_app.install.追加科目表入口"                # 第三步：同步会计科目
]

# 2. 升级/迁移后执行（包含翻译和科目同步）
# 注意：这里只保留这一处，把后面那个重复的 after_migrate 删掉！
after_migrate = [
    "fengjing_app.fengjing_business.doctype.fengjing_product_capture_settings.fengjing_product_capture_settings.seed_product_capture_settings",
    "fengjing_app.install.追加科目表入口"     #加载新的科目表
]

# 3. 系统内新公司创建时的初始化
doc_events = {
    "Company": {
        "after_insert": "fengjing_app.install.在系统内新建公司"
    },
    "Journal Entry": {
        "before_validate": "fengjing_app.events.journal_entry.validate_journal_entry_foreign_amounts"
    },
    "Stock Entry": {
        "before_validate": "fengjing_app.fengjing_business.doctype.analysis_material_movement.analysis_material_movement.validate_product_bundle_movement"
    },
    "Material Request": {
        "before_validate": "fengjing_app.fengjing_business.doctype.analysis_material_movement.analysis_material_movement.validate_material_request_product_bundles"
    }
}

def run_tiktok_sync():
    from fengjing_app.fengjing_business.doctype.tiktok_order_configuration.tiktok_sync import run_scheduled_sync

    run_scheduled_sync()


# ERPNext 的原生冲回只交换标准借贷字段；丰境的外币辅助字段也要同时交换。
override_whitelisted_methods = {
    "erpnext.accounts.doctype.journal_entry.journal_entry.make_reverse_journal_entry":
        "fengjing_app.events.journal_entry.make_reverse_journal_entry_with_foreign_amounts"
}

# 只有在“整页刷新”或者“重新进入系统”加载初始化数据时，才会调用一次。
extend_bootinfo = "fengjing_app.install.新系统公司执行的净化科目表"
# 只全局加载每个 Desk 页面都需要的运行时脚本。
# 图表、节点图、Three.js 和 Excalidraw 由具体页面通过 frappe.require 按需加载。
app_include_js = [
    "/assets/fengjing_app/js/runtime/fengjing_init_check.js?v=20261006-2",
    "/assets/fengjing_app/js/runtime/ai_gateway.js?v=20261104-3",
    "/assets/fengjing_app/js/runtime/runtime_ui.js?v=20261020-1",
]

# ERPNext 标准单据的丰境业务脚本，仅在打开对应单据时加载。
doctype_js = {
    "Item": "public/js/runtime/item.js",
    "Journal Entry": "public/js/runtime/journal_entry.js",
    "Sales Invoice": "public/js/runtime/sales_invoice.js",
    "Stock Entry": "public/js/runtime/stock_entry.js",
    "Material Request": "public/js/runtime/material_request.js",
    "TikTok Order Sync Configuration": "public/js/runtime/tiktok_sync_configuration.js",
    "TikTok Aftersales Sync Configuration": "public/js/runtime/tiktok_sync_configuration.js",
    "TikTok Statement Sync Configuration": "public/js/runtime/tiktok_sync_configuration.js",
    "TikTok Statement Transaction Sync Configuration": "public/js/runtime/tiktok_sync_configuration.js",
    "TikTok Payout Sync Configuration": "public/js/runtime/tiktok_sync_configuration.js",
    "TikTok Shop Performance Sync Configuration": "public/js/runtime/tiktok_sync_configuration.js",
}


# 各平台后台调度入口
scheduler_events = {
    "all": [
        "fengjing_app.fengjing_business.device_service.cleanup_expired",
        "fengjing_app.fengjing_business.doctype.fengjing_product_capture.shopify_push.resume_waiting_shopify_pushes",
        "fengjing_app.hooks.run_tiktok_sync",
        "fengjing_app.hooks.run_amazon_rankings",
        "fengjing_app.hooks.run_amazon_orders",
        "fengjing_app.hooks.run_amazon_finances",
        "fengjing_app.hooks.run_amazon_balances",
        "fengjing_app.hooks.run_amazon_advertising",
        "fengjing_app.hooks.run_amazon_fba_inventory",
        "fengjing_app.hooks.run_amazon_fba_inventory_ledger",
        "fengjing_app.hooks.run_amazon_fba_customer_returns",
        "fengjing_app.hooks.run_amazon_fba_fulfilled_shipments",
        "fengjing_app.hooks.run_amazon_fba_customer_shipment_sales",
        "fengjing_app.hooks.run_amazon_fba_inbound_shipments",
        "fengjing_app.hooks.run_amazon_awd_inventory",
        "fengjing_app.hooks.run_amazon_awd_inbound_shipments",
        "fengjing_app.hooks.run_ozon_orders",
        "fengjing_app.hooks.run_ozon_rankings",
        "fengjing_app.hooks.run_ozon_prices",
        "fengjing_app.hooks.run_ozon_finances",
        "fengjing_app.hooks.run_ozon_settlement_statements"
    ],
    "hourly": [
        "fengjing_app.fengjing_business.doctype.fengjin_calendar_weather_forecast.weather_sync.sync_selected_weather",
    ],
    "daily": [
        "fengjing_app.fengjing_business.device_service.purge_audit",
        "fengjing_app.fengjing_business.doctype.amazon_rank_sku_log.amazon_rank_sku_log.清理过期排名日志",
        "fengjing_app.fengjing_business.doctype.fengjin_calendar_holiday.holiday_sync.sync_selected_holidays",
    ]
}

# APP图标
app_logo_url = "/assets/fengjing_app/images/fengjing-logo.svg"


add_to_apps_screen = [
    {
        "name": "fengjing_app",
        "logo": "/assets/fengjing_app/images/fengjing-logo.svg",
        "title": "丰境业务APP",
        "route": "/desk/fengjing-business/丰境业务app",
        "sequence_id": 50,
    }
]
