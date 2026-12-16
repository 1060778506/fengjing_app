frappe.pages["amazon-ads-analysis"].on_page_load = function (wrapper) {
    const page = frappe.ui.make_app_page({ parent: wrapper, title: "亚马逊广告分析中心", single_column: true });
    wrapper.adsAnalysis = new AmazonAdsAnalysis(page.main[0] || page.main);
};
frappe.pages["amazon-ads-analysis"].on_page_show = wrapper => wrapper.adsAnalysis?.init();

class AmazonAdsAnalysis {
    constructor(root) {
        this.root = root;
        this.tabs = {overview:"广告总览", products:"商品分析", campaigns:"广告活动", targets:"定向策略",
            terms:"搜索词分析", placements:"广告位置", purchased:"实际购买商品", hourly:"小时分析",
            billing:"广告账单", diagnosis:"广告诊断"};
        this.labels = {cost:"广告花费",sales:"广告销售额",purchases:"归因订单",units_sold:"归因件数",
            impressions:"展示量",clicks:"点击量",ctr:"点击率",cvr:"转化率",cpc:"CPC",acos:"ACOS",roas:"ROAS",cpa:"每单花费",
            report_date:"报表日期",seller_sku:"商品 / SKU",campaign_name:"广告活动",ad_group_name:"广告组",target:"投放目标",
            bid:"当前竞价",match_type:"匹配方式",search_term:"搜索词",placement_classification:"广告位置",
            advertised_sku:"推广 SKU",purchased_asin:"实际购买 ASIN",relation:"归属",report_hour:"时段",
            state:"当前状态",ad_product:"广告类型",orders:"已发货订单",share:"广告单占比估算",organic:"自然单估算",
            order_sales:"已发货订单金额",tacos:"TACOS",net:"订单及退款净额",shipped:"发货件数",unit:"估算单位成本",cost_doc:"成本来源",
            before:"广告前贡献估算",after:"广告后贡献估算",breakeven:"保本 ACOS 估算",action:"建议",reason:"依据",subject:"诊断对象",
            invoice_number:"发票号 / 明细",invoice_date:"开票日期",invoice_status:"付款状态",from_date:"计费周期",
            coverage:"日报天数",spend:"同期报表花费",diff:"应付 − 报表",amount_due:"发票应付",remaining_due:"未付",
            target_amount:"账单折算金额",paid:"成功付款",exchange_rate:"账单汇率"};
        this.trans = {"United States":"美国","Canada":"加拿大","Mexico":"墨西哥","Brazil":"巴西",
            SPONSORED_PRODUCTS:"商品推广 SP",SPONSORED_BRANDS:"品牌推广 SB",SPONSORED_DISPLAY:"展示推广 SD",
            ENABLED:"启用",PAUSED:"已暂停",ARCHIVED:"已归档",PAID_IN_FULL:"已付清", "(Other)":"其他（未细分）",
            "close-match":"紧密匹配","loose-match":"宽泛匹配", complements:"关联商品",substitutes:"同类商品",
            TARGETING_EXPRESSION_PREDEFINED:"自动匹配",TARGETING_EXPRESSION:"商品定向",BROAD:"广泛",EXACT:"精准",PHRASE:"词组",
            "Top of Search on-Amazon":"搜索结果首页顶部","Detail Page on-Amazon":"商品详情页","Other on-Amazon":"站内其他位置","Off Amazon":"站外"};
        this.money = new Set("cost sales cpa cpc budget bid unit order_sales before after net amount_due remaining_due spend diff paid".split(" "));
        this.percent = new Set("acos ctr cvr tacos breakeven share".split(" "));
        this.f = {tab:"overview",level:"campaign",goal:10,min_clicks:10,limit_cost:5};
        this.metric = "cost";
        this.seq = 0;
        this.root.innerHTML = `<div class="ada"><section class="ada-hero">
            <div><small>AMAZON ADS</small><h1>亚马逊广告分析中心</h1><p class="ada-status"></p></div>
            <div class="ada-tools"><a href="/desk/fengjing-business/amazon-finance">财务交易中心 ↗</a>
            <button data-do="refresh">刷新数据</button></div></section>
            <section class="ada-panel ada-filters"></section><nav class="ada-tabs" aria-label="分析报表"></nav>
            <div class="ada-notice" role="status"></div><main class="ada-content"></main></div>`;
        this.$ = s => this.root.querySelector(s);
        this.root.addEventListener("click", e => this.click(e));
        this.root.addEventListener("error", e => {if(e.target.tagName === "IMG")e.target.hidden=true;},true);
        this.root.addEventListener("change", e => this.change(e));
        this.root.addEventListener("keydown", e => {
            if(e.key==="Escape"){this.expanded=false;this.$(".ada-table")?.classList.remove("large");}
            if(e.target.dataset.k === "search" && e.key === "Enter") {
                e.preventDefault();
                e.target.blur();
            }
        });
        this.observer = new ResizeObserver(()=>this.chart?.resize());
        this.observer.observe(this.root);
    }
    esc(v) {
        return String(v ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
    }
    t(v) { return Object.hasOwn(this.trans,v) ? this.trans[v] : v; }
    async api(method,args) {
        const r = await frappe.call({method:"fengjing_app.fengjing_business.page.amazon_ads_analysis.amazon_ads_analysis."+method,args});
        if (!r.message || r.exc) throw new Error("load");
        return r.message;
    }
    busy(msg) {
        this.$(".ada-notice").textContent = msg;
        this.$(".ada-content").inert = Boolean(msg);
        this.$(".ada-content").style.opacity = msg ? ".45" : "";
    }
    error() {
        this.busy("读取失败，请检查访问权限或点击刷新数据。");
        this.$(".ada-content").replaceChildren();
    }
    async init(site=this.f.site) {
        const seq = ++this.seq;
        this.busy("正在读取广告站点…");
        try {
            const opts = await this.api("get_options",{site:site || ""});
            if (seq !== this.seq) return;
            if (!opts.sites.length) {this.busy("暂无可用的广告站点，请先启用站点配置。");return;}
            const f = this.f;
            if(f.site !== opts.site) {
                Object.assign(f,{site:opts.site,sku:"",group:"",campaign:"",search:"",page:1});
                this.cny=false;
                this.fx=opts.rate?.exchange_rate || "";
                this.monthYear=Number(opts.today.slice(0,4));
                if(!f.start) {
                    f.end=this.offset(opts.today,-1);
                    f.start=this.offset(f.end,-29);
                }
            }
            this.opts=opts;
            this.site=opts.sites.find(s=>s.name===f.site);
            await this.load();
        } catch(e) { if(seq===this.seq)this.error(); }
    }
    offset(day,n) {return new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10);}
    bounds(month) {
        const start=month+"-01";
        const end=new Date(Date.UTC(+month.slice(0,4),+month.slice(5),0)).toISOString().slice(0,10);
        return {start,end};
    }
    select(k,label,items,value=this.f[k],empty="全部",disabled=false) {
        return `<label>${label}<select data-k="${k}" ${disabled?"disabled":""}>
            ${empty?`<option value="">${disabled?"此报表不适用":empty}</option>`:""}
            ${disabled?"":items.map(([v,l])=>`<option value="${this.esc(v)}" ${String(v)===String(value)?"selected":""}>${this.esc(l)}</option>`).join("")}</select></label>`;
    }
    input(k,label,type="date",value=this.f[k]) {
        return `<label>${label}<input type="${type}" data-k="${k}" value="${this.esc(value)}" ${type==="number"?'min="0.000001" step="any"':""}></label>`;
    }
    button(action,label,on=false,value="") {
        return `<button type="button" data-do="${action}" data-v="${this.esc(value)}" class="${on?"on":""}" aria-pressed="${on}">${this.esc(label)}</button>`;
    }
    filters() {
        const f=this.f, o=this.opts, bill=f.tab==="billing";
        const sku=["overview","products","campaigns","purchased","hourly"].includes(f.tab);
        const group=!bill && f.tab!=="placements";
        const options=Object.entries(o.groups).filter(([,v])=>!f.campaign||v[1]===f.campaign).map(([k,v])=>[k,v[0]]);
        const currencies=[["local",this.site.currency_code],["cny","人民币估算"]];
        const year=Number(o.today.slice(0,4));
        this.$(".ada-filters").innerHTML=`<div class="ada-row"><strong>站点</strong>
            ${o.sites.map(s=>this.button("site",this.t(s.country),s.name===f.site,s.name)).join("")}
            <i></i><strong>快捷日期</strong>${[0,7,14,30,60,90].map(n=>this.button("range",n?`近${n}天`:"今天",f.end===this.offset(o.today,n?-1:0)&&f.start===this.offset(o.today,-n),n)).join("")}
            ${this.button("reset","重置筛选")}</div>
            <div class="ada-row"><strong>月份</strong>${this.select("year","",Array.from({length:6},(_,i)=>[year-i,(year-i)+"年"]),this.monthYear,"")}
            ${Array.from({length:12},(_,i)=>{
                const m=this.monthYear+"-"+String(i+1).padStart(2,"0"),b=this.bounds(m);
                return this.button("month",(i+1)+"月",b.start>=f.start&&b.end<=f.end,m);
            }).join("")}<span>按住 Shift 选择连续月份</span></div>
            <div class="ada-fields">
            ${this.input("start",bill?"开票起日":"开始日期") }${this.input("end",bill?"开票止日":"结束日期")}
            ${this.select("site","店铺",o.sites.map(s=>[s.name,s.amazon_store]),f.site,"")}
            ${this.select("sku","物料 / SKU",Object.entries(o.skus).map(([k,v])=>[k,[k,v[0],v[1],v[2]].filter(Boolean).join(" · ")]),f.sku,"全部",!sku)}
            ${this.select("campaign","广告活动",Object.entries(o.campaigns),f.campaign,"全部",bill)}
            ${this.select("group","广告组",options,f.group,"全部",!group)}
            ${this.select("product","广告类型",["SPONSORED_PRODUCTS","SPONSORED_BRANDS","SPONSORED_DISPLAY"].map(k=>[k,this.t(k)]),f.product,"全部",bill)}
            ${this.select("currency","显示币种",currencies,this.cny?"cny":"local","")}</div>
            ${this.cny?`<div class="ada-row ada-rate">${this.input("fx",`1 ${this.esc(this.site.currency_code)} 折合人民币`,"number",this.fx)}
            <span>${o.rate?"参考 "+o.rate.invoice_date+" 广告发票汇率，可修改":"请填写换算汇率"} · 仅用于页面估算</span></div>`:"" }`;
        this.$(".ada-tabs").innerHTML=Object.entries(this.tabs).map(([k,v])=>this.button("tab",v,k===f.tab,k)).join("");
    }
    async load() {
        const seq=++this.seq;
        this.filters();
        if(!this.f.start||!this.f.end||this.f.start>this.f.end){
            this.busy("请选择有效的起止日期。");return;
        }
        if(this.cny && !(Number(this.fx)>0)){this.busy("请填写有效的人民币换算汇率。");return;}
        this.busy("正在汇总广告数据…");
        try {
            const data=await this.api("get_analysis",{filters:JSON.stringify(this.f)});
            if(seq!==this.seq)return;
            this.data=data;
            this.busy("");
            this.render();
        } catch(e) {if(seq===this.seq){console.error(e);this.error();}}
    }
    resetTable() {Object.assign(this.f,{page:1,sort:"",direction:"",search:"",action:"",weekday:"",zero:0});}
    change(e) {
        const el=e.target,k=el.dataset.k,v=el.value;
        if(!k||!this.opts)return;
        const f=this.f;
        if(k==="site")return this.init(v);
        if(k==="year"){this.monthYear=+v;this.filters();return;}
        if(k==="metric"){this.metric=v;this.render();return;}
        if(k==="currency") this.cny=v==="cny";
        else if(k==="fx")this.fx=v;
        else {
            if(k==="campaign")f.group="";
            if(k==="start"||k==="end")this.anchor=null;
            if(k==="level")this.resetTable();
            if(["goal","limit_cost","min_clicks"].includes(k)&&!(+v>0)){el.value=f[k];return;}
            f[k]=el.type==="checkbox"?Number(el.checked):v;
        }
        f.page=1;
        this.load();
    }
    click(e) {
        const el=e.target.closest("[data-do]");
        if(!el)return;
        const k=el.dataset.do,v=el.dataset.v, f=this.f;
        if(k==="refresh")return this.init();
        if(!this.opts)return;
        if(k==="site")return this.init(v);
        if(k==="bill"){
            const line=el.closest("tr").nextElementSibling;
            line.hidden=!line.hidden;el.setAttribute("aria-expanded",String(!line.hidden));return;
        }
        if(k==="expand"){
            this.expanded=this.$(".ada-table").classList.toggle("large");return;
        }
        if(k==="tab"){
            f.tab=v;this.expanded=false;this.resetTable();
            if(!["overview","products","campaigns","purchased","hourly"].includes(v))f.sku="";
            if(["billing","placements"].includes(v))f.group="";
            if(v==="billing")f.product=f.campaign="";
        }
        if(k==="range"||k==="reset"){
            if(k==="reset"){f.campaign=f.product=f.sku=f.group="";this.resetTable();}
            f.end=this.offset(this.opts.today,v==="0"?0:-1);f.start=this.offset(this.opts.today,-Number(v||30));
            this.anchor=null;
        }
        if(k==="month"){
            if(!e.shiftKey||!this.anchor)this.anchor=v;
            const [a,b]=[v,this.anchor].sort();f.start=this.bounds(a).start;f.end=this.bounds(b).end;
        }
        if(k==="sort"){f.direction=f.sort===v&&f.direction==="desc"?"asc":"desc";f.sort=v;}
        if(k==="weekday") f.weekday=String(f.weekday)===v?"":v;
        if(k==="campaign"){this.expanded=false;this.resetTable();f.campaign=v;f.group="";f.tab="campaigns";f.level="group";}
        if(k==="group"){this.expanded=false;this.resetTable();f.tab="terms";f.sku="";f.campaign=el.dataset.c;f.group=v;}
        f.page=k==="page"?Number(v):1;
        this.load();
    }

    amount(key,n) {
        if(n==null||n==="")return "—";
        const money=this.money.has(key),pct=this.percent.has(key);
        const unit=money?({USD:"$",CAD:"CA$",MXN:"MX$",BRL:"R$",CNY:"¥"}[this.cny?"CNY":this.data.currency]||this.data.currency+" "):"";
        const val=Number(n)*(money&&this.cny?Number(this.fx):1);
        const digits=money||pct||key==="roas"?2:0;
        return unit+val.toLocaleString("en-US",{minimumFractionDigits:digits,maximumFractionDigits:digits})+(pct?"%":"");
    }
    kpis(d) {
        const keys=this.f.tab==="purchased"?["sales","purchases","units_sold"]:["cost","sales","purchases","acos","roas","impressions","clicks","cpc"];
        const comparable=d.prev_days===d.days&&d.days===Math.round((Date.parse(this.f.end)-Date.parse(this.f.start))/86400000)+1;
        return `<section class="ada-kpis">${keys.map(k=>{
            const cur=d.summary?.[k],prior=d.previous?.[k];
            let sub="";
            if(d.previous){
                const diff=cur!=null&&prior&&comparable?(cur-prior)/prior*100:null;
                sub=`<small>上期 ${this.amount(k,prior)} ${diff!=null?`<b>${diff>0?"+":""}${diff.toFixed(1)}%</b>`:""}</small>`;
            }
            return `<article><span>${this.labels[k]}</span><strong>${this.amount(k,cur)}</strong>${sub}</article>`;
        }).join("")}</section>`;
    }
    comparison(d) {
        if(!d.previous)return "";
        return `<div class="ada-caption">对比上期 ${d.prev_start} 至 ${d.prev_end} · 本期有记录 ${d.days} 天，上期 ${d.prev_days} 天 · 仅在两期每天均有记录时显示变化率</div>`;
    }
    overview(d) {
        if(!d.trend.length)return "";
        return `<section class="ada-charts"><article class="ada-panel"><header><h3>每日趋势</h3>
            <div class="ada-legend"><span>花费</span><span>销售额</span></div></header>
            <div class="ada-trend"></div></article>
            <article class="ada-panel"><header><h3>广告活动花费占比</h3><span>前 6 项</span></header>
            <div class="ada-leaders">${d.leaders.map(r=>{
                const pct=d.summary.cost?r.cost/d.summary.cost*100:0;
                return `<button data-do="campaign" data-v="${this.esc(r.campaign_id)}"><span>${this.esc(r.campaign_name)}</span>
                <b>${this.amount("cost",r.cost)} · ${pct.toFixed(1)}%</b><i><em style="width:${pct}%"></em></i></button>`;
            }).join("")}</div></article></section>`;
    }
    draw() {
        const node=this.$(".ada-trend");
        if(!node)return;
        if(!window.echarts){
            frappe.require("/assets/fengjing_app/js/图表-echarts.js",()=>{
                if(node.isConnected&&window.echarts)this.draw();
            });
            return;
        }
        const days=[],map=new Map(this.data.trend.map(r=>[r.report_date,r]));
        for(let day=this.f.start;day<=this.f.end;day=this.offset(day,1))days.push(day);
        this.chart=window.echarts.init(node);
        this.chart.setOption({
            animation:false,color:["#366ee8","#0ba78e"],grid:{left:56,right:22,top:15,bottom:36},
            tooltip:{trigger:"axis",renderMode:"richText"},
            xAxis:{type:"category",data:days,axisLabel:{formatter:x=>x.slice(5),hideOverlap:true},axisTick:{show:false}},
            yAxis:{type:"value",splitLine:{lineStyle:{color:"#e7edf6"}}},
            series:["cost","sales"].map((k,i)=>({type:i?"line":"bar",name:this.labels[k],
                data:days.map(day=>map.has(day)?Number((map.get(day)[k]*(this.cny?this.fx:1)).toFixed(2)):null),
                showSymbol:days.length<=35,symbolSize:5,barMaxWidth:22,itemStyle:i?{}:{borderRadius:[3,3,0,0]}}))
        });
    }
    heat(d) {
        const metric=this.metric, weekdays="一二三四五六日".split("");
        const map=new Map(d.cells.map(r=>[r.weekday*24+r.report_hour,r]));
        const max=Math.max(...d.cells.map(c=>c[metric]||0),0.01);
        const tr=weekdays.map((name,i)=>{
            const tds=Array.from({length:24},(_,h)=>{
                const r=map.get(i*24+h),value=r?.[metric],level=value==null?0:Math.sqrt(value/max);
                const text=this.amount(metric,value);
                const label=`周${name} ${h}:00 · ${this.labels[metric]} ${text}`;
                return `<td title="${label}" style="background:${value==null?"#f4f7fa":`rgba(30,99,212,${.09+.9*level})`};color:${level>.56?"white":"#284169"}">${text}</td>`;
            }).join("");
            return `<tr><th>${this.button("weekday","周"+name,String(this.f.weekday)===String(i),i)}</th>${tds}</tr>`;
        }).join("");
        return `<article class="ada-panel ada-heat"><header><h3>星期 × 小时</h3>
            <span>点击星期筛选下方时段 · ${this.esc(d.zones.join(" / ")||this.site.timezone)}</span>
            ${this.select("metric","",["cost","sales","purchases","clicks","impressions","acos"].map(k=>[k,this.labels[k]]),metric,"")}</header>
            <div class="ada-scroll"><table><thead><tr><th>小时</th>${Array.from({length:24},(_,h)=>`<th>${h}</th>`).join("")}</tr></thead>
            <tbody>${tr}</tbody></table></div></article>`;
    }
    columns() {
        const k=this.f.tab;
        const all="cost sales purchases acos roas impressions clicks ctr cpc cvr cpa units_sold";
        const grouped=this.f.level==="group";
        this.labels.budget=grouped?"当前默认竞价":"当前预算";
        const columns={
            overview:"report_date "+all,
            products:"seller_sku cost sales purchases acos after before breakeven orders organic share tacos order_sales net shipped unit cost_doc roas impressions clicks ctr cpc cvr cpa units_sold",
            campaigns:(grouped?"ad_group_name campaign_name":"campaign_name")+" state budget ad_product "+all,
            targets:"target match_type bid state "+all+" campaign_name ad_group_name",
            terms:"search_term target "+all+" match_type campaign_name ad_group_name",
            placements:"placement_classification campaign_name "+all,
            purchased:"advertised_sku purchased_asin relation purchases units_sold sales",
            hourly:"report_hour "+all,
            billing:"invoice_number invoice_date from_date invoice_status amount_due paid remaining_due spend diff coverage exchange_rate target_amount",
            diagnosis:"subject action reason cost purchases acos clicks sales cpc bid campaign_name ad_group_name"
        };
        return columns[k].split(" ");
    }
    cell(r,k) {
        const v=r[k],esc=x=>this.esc(x),small=x=>x?`<small>${esc(x)}</small>`:"";
        const link=(action,value,label)=>`<button class="ada-link" data-do="${action}" data-v="${esc(value)}" data-c="${esc(r.campaign_id)}">${esc(label)}</button>`;
        if(k==="relation")return r.purchased_asin==="(Other)"?"未细分":r.advertised_asin===r.purchased_asin?"同款":"跨商品";
        if(k==="invoice_number")return `<button class="ada-link" data-do="bill" aria-expanded="false">▸ ${esc(v)}</button>`;
        if(k==="from_date")return esc([v,r.to_date].filter(Boolean).join(" 至 ")||"—");
        if(k==="target_amount")return r.target_currency&&v!=null?esc(r.target_currency+" "+Number(v).toFixed(2)):"—";
        if(k==="report_hour")return `${String(v).padStart(2,"0")}:00 – ${String(v).padStart(2,"0")}:59`;
        if(k==="seller_sku"){
            const image=/^\/(?:private\/)?files\//.test(r.item_image||"")?`<img loading="lazy" src="${esc(r.item_image)}" alt="">`:"";
            return `<div class="ada-item">${image}<div><b>${esc(v||r.asin)}</b>${small(r.item_name)}${small([r.item_code,r.asin].filter(Boolean).join(" · "))}</div></div>`;
        }
        if(k==="advertised_sku")return esc(v||r.advertised_asin)+small(r.advertised_item_name||r.advertised_asin);
        if(k==="purchased_asin")return esc(this.t(v))+small(r.purchased_item_name||r.purchased_product_name);
        if(k==="campaign_name"&&v)return link("campaign",r.campaign_id,v);
        if(k==="ad_group_name"&&v)return link("group",r.ad_group_id,v);
        if(k==="cost_doc"&&v)return `<a href="/desk/sales-invoice/${encodeURIComponent(v)}" target="_blank" rel="noopener">${esc(v)}</a>`;
        if(k==="action"||k==="state"||k==="invoice_status")return v?`<span class="ada-tag ${["ENABLED","PAID_IN_FULL","精准候选"].includes(v)?"good":""}">${esc(this.t(v))}</span>`:"—";
        if(typeof v==="number"&&k!=="exchange_rate")return this.amount(k,v);
        return esc(this.t(v)||"—");
    }
    detail(r,n) {
        return `<tr hidden class="ada-lines"><td colspan="${n}"><b>${this.esc(r.invoice_number)} · 账单明细</b>
            ${r.lines.map(x=>`<div><span>${this.esc(x.line_type)}</span><span>${this.esc(x.line_date||"")}</span>
            <span>${this.esc(x.description)}</span><b>${this.amount("cost",x.line_amount)}</b></div>`).join("")||" 暂无明细"}</td></tr>`;
    }
    note() {
        const f=this.f;
        const full=!f.campaign&&!f.product&&!f.group;
        const notes={
            overview:"按广告站点日期汇总，近 N 天截至站点昨日，空缺日不补零。点击活动查看广告组。",
            products:full?"自然单估算＝同期已发货订单数减广告归因单，两者日期口径不同。广告前贡献＝订单及退款净额减发货件数 × 截止期末最近一张销售发票的出库单位成本。广告后再减报表花费。未计退货入库、仓储、其他店铺费用及账单调整，不能作为最终利润。保本 ACOS 为广告前贡献除以已发货订单金额。":"已限定广告范围。清除广告类型、活动和广告组筛选后，可查看整款商品的订单与贡献估算。",
            campaigns:"点击广告活动查看广告组，点击广告组查看对应搜索词。状态和预算来自最新结构同步。",
            terms:"搜索词按投放目标和广告组分开。亚马逊没有提供逐词 SKU 归属。",
            targets:"竞价和启停状态取自最近一次广告结构同步。定向报表不区分 SKU。",
            placements:"广告位置按活动汇总，不细分到广告组或 SKU。",
            purchased:"按推广商品与实际成交商品汇总。归因更新可能滞后，其他代表平台未细分的商品。",
            billing:"按开票日筛选，点击发票号查看明细。同期花费按发票首尾日期汇总，首尾日可能跨账单，缺日报时不计算差额。付款行单独展示。账单汇率和折算金额保持原值。",
            diagnosis:"仅提供建议，不修改投放。零单耗费达到花费或点击阈值即提示，精准候选要求至少 2 单且 ACOS 不高于目标。降低竞价建议针对达到点击阈值的定向。商品保本线为估算值。",
            hourly:"按广告报表时区汇总。小时数据独立采集，较早日期可能没有记录。"
        };
        return notes[f.tab];
    }

    table(d) {
        const f=this.f,cols=this.columns(),max=Math.max(1,Math.ceil(d.count/d.size));
        const ths=cols.map(k=>{
            const title=this.labels[k],arrow=f.sort===k?(f.direction==="asc"?" ↑":" ↓"):"";
            return `<th>${k==="relation"?title:this.button("sort",title+arrow,!!arrow,k)}</th>`;
        }).join("");
        const lines=d.rows.map(r=>`<tr>${cols.map(k=>{
            const num=typeof r[k]==="number",tone=["after","before","diff"].includes(k)&&r[k]!=null?(r[k]<0?"neg":"pos"):"";
            return `<td class="${num?"num":""} ${tone}">${this.cell(r,k)}</td>`;
        }).join("")}</tr>${r.lines?this.detail(r,cols.length):""}`).join("");
        const pages=`<div class="ada-pager"><span>${d.count} 条</span><button data-do="page" data-v="${d.page-1}" ${d.page===1?"disabled":""}>上一页</button>
            <span>${d.page} / ${max}</span><button data-do="page" data-v="${d.page+1}" ${d.page===max?"disabled":""}>下一页</button>${this.button("expand","放大 / 还原")}</div>`;
        const actions=["零单耗费","精准候选","考虑降低竞价","超过保本线","复核亏损"];
        const diagnostic=`<div class="ada-row ada-diagnostic">${this.input("goal","目标 ACOS (%)","number")}
            ${this.input("limit_cost",`零单花费 (${this.esc(d.currency)})`,"number")}
            ${this.input("min_clicks","点击阈值","number")}
            ${this.select("action","建议类型",actions.map(a=>[a,a]))}</div>`;
        const tools={
            campaigns:this.select("level","",[["campaign","按活动"],["group","按广告组"]],f.level,""),
            terms:`<label class="ada-check"><input type="checkbox" data-k="zero" ${f.zero?"checked":""}>只看花费未出单</label>`
        };
        return `<article class="ada-panel ada-table">
          <header><h3>${f.tab==="overview"?"每日明细":this.tabs[f.tab]}</h3>
          ${tools[f.tab]||""}
          ${!["overview","hourly"].includes(f.tab)?`<label><input data-k="search" type="search" placeholder="搜索明细，回车筛选" value="${this.esc(f.search)}"></label>`:""}
          ${pages}</header>
          ${f.tab==="diagnosis"?diagnostic:""}
          <div class="ada-note">${this.note()}</div>
          <div class="ada-scroll"><table><thead><tr>${ths}</tr></thead><tbody>${lines}</tbody></table>
          ${!lines?`<p class="ada-empty">${d.total?"未找到匹配的明细":f.tab==="diagnosis"&&d.days?"没有符合当前阈值的建议":"所选范围暂无记录"}</p>`:""}</div></article>`;
    }
    render() {
        this.chart?.dispose();
        this.chart=null;
        const d=this.data,tab=this.f.tab;
        const status=this.$(".ada-status");
        status.textContent=[this.t(this.site.country),this.site.timezone,this.cny?"CNY 估算":d.currency,
            d.first?`报表 ${d.first} 至 ${d.last}`:"",d.refreshed?"最近写入 "+String(d.refreshed).slice(0,16):""].filter(Boolean).join("   ·   ");
        const content=this.$(".ada-content");
        const progress=d.status && d.status!=="成功"?`<div class="ada-progress">${this.esc([d.status,d.progress].filter(Boolean).join(" · "))}</div>`:"";
        const attention=["待补抓","历史任务异常","待人工核对"].includes(d.coverage);
        const coverage=d.coverage?`<details class="ada-coverage ${attention?"attention":""}" ${attention||d.expired?"open":""}>
            <summary>历史日报 · ${this.esc(d.coverage)}　每日同步 · ${this.esc(d.daily_at?.slice(0,16)||"—")}　小时同步 · ${this.esc(d.hourly_at?.slice(0,16)||"—")}</summary>
            <div>${this.esc(d.coverage_note)}</div>${d.expired?`<div>${this.esc(d.expired)}</div>`:""}</details>`:"";
        content.innerHTML=progress+coverage+(tab==="billing"?"":this.kpis(d))+this.comparison(d)
            +(tab==="overview"?this.overview(d):tab==="hourly"?this.heat(d):"")+this.table(d);
        if(this.expanded)this.$(".ada-table").classList.add("large");
        this.draw();
    }
}
