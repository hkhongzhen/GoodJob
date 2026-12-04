import assert from "node:assert/strict";
import { buildAcquisitionCliPrompt, buildResearchCliPrompt, buildTenderDailyCliPrompt } from "./ai-engine-prompts.js";
import {
  BUSINESS_CONTEXT_SCENE_BUDGETS,
  buildTeamBusinessContext,
  deriveProductLinesFromCatalog,
  sanitizeTeamBusinessAiContext,
  writeTeamBusinessAiContext
} from "./business-context.js";
import { createLeadFromSource } from "./server-core.js";
import { lfindPrompt } from "./routes/lead-finder.js";
import { app } from "./server.js";
import { getStore } from "./store.js";
import type { SessionUser } from "./types.js";

const server = app.listen(0);
await new Promise<void>((resolve, reject) => {
  server.once("listening", resolve);
  server.once("error", reject);
});
const address = server.address();
if (!address || typeof address === "string") throw new Error("Cannot start test server");
const baseUrl = `http://127.0.0.1:${address.port}`;

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { response, json };
}

const store = getStore();
const originalCompanyProfiles = structuredClone(store.companyProfiles);
const originalProducts = structuredClone(store.products);
const originalLeads = structuredClone(store.leads);
const originalLetterheads = structuredClone(store.documentLetterheads);

const manager = store.users.find((u) => u.id === "u_admin") as SessionUser;
const sales = store.users.find((u) => u.id === "u_sales_shirley") as SessionUser;
assert.ok(manager, "expected admin user in seed store");
assert.ok(sales, "expected sales user in seed store");

const loginManager = await request("/api/auth/login", {
  method: "POST",
  body: JSON.stringify({ email: manager.email, password: "goodjob123" })
});
assert.equal(loginManager.response.ok, true);
const managerAuth = `Bearer ${String(loginManager.json.token)}`;

const loginSales = await request("/api/auth/login", {
  method: "POST",
  body: JSON.stringify({ email: sales.email, password: "goodjob123" })
});
assert.equal(loginSales.response.ok, true);
const salesAuth = `Bearer ${String(loginSales.json.token)}`;

try {
  // 1. 保存企业档案与多条产品线到 /api/business-context（普通销售只读、管理员可写）
  const salesForbidden = await request("/api/business-context", {
    method: "PUT",
    headers: { authorization: salesAuth },
    body: JSON.stringify({ profile: { companyName: "Hack" }, aiContext: {} })
  });
  assert.equal(salesForbidden.response.status, 403, "普通业务员不得修改企业与产品基座");

  const putRes = await request("/api/business-context", {
    method: "PUT",
    headers: { authorization: managerAuth },
    body: JSON.stringify({
      syncLetterhead: true,
      profile: {
        companyName: "NovaFlow Industrial Co.",
        website: "https://novaflow.example.com",
        email: "export@novaflow.example.com",
        phone: "+86 574 8888 9999",
        address: "No.88 Industrial Park, Ningbo, China",
        productSummary: "Industrial valves, precision solar mounting brackets, and LED high-bay fixtures"
      },
      aiContext: {
        elevatorPitch: "ISO-9001 manufacturer supplying precision valves, solar mounting hardware, and industrial LED lighting.",
        companyIntro: "Founded in 2012 with 3 automated CNC & die-casting workshops exporting to 40+ countries.",
        coreAdvantages: [
          "ISO-9001 & CE/TUV certified",
          "7-day rapid sample turnaround",
          "OEM/ODM custom engineering"
        ],
        targetMarkets: "Germany, UAE, Saudi Arabia",
        idealCustomerProfile: "Industrial EPC contractors, solar installers, and warehouse builders",
        excludedIndustries: "Retail DIY hobbyists, dropshipping stores",
        tonePreference: "Concise, technical, non-salesy",
        productLines: [
          {
            id: "pl_solar",
            nameZh: "光伏屋顶安装支架系统",
            nameEn: "Aluminum Solar Mounting Brackets & Rail Systems",
            targetScenarios: "solar EPC, rooftop PV installers, photovoltaic contractors, aluminum solar rails",
            keyStrengths: "TUV wind-load certified 6005-T5 aluminum with 15-year warranty",
            keywords: ["solar", "photovoltaic", "pv", "mounting", "光伏", "太阳能"],
            linkedCategories: [],
            enabled: true
          },
          {
            id: "pl_valves",
            nameZh: "工业耐腐蚀不锈钢阀门",
            nameEn: "Stainless Steel Industrial Ball & Butterfly Valves",
            targetScenarios: "water treatment plants, chemical piping, municipal pipeline engineering",
            keyStrengths: "SS316L body with API/CE pressure testing",
            keywords: ["valve", "pipeline", "water treatment", "stainless", "阀门", "水处理"],
            linkedCategories: [],
            enabled: true
          },
          {
            id: "pl_led",
            nameZh: "工业高棚 LED 照明灯具",
            nameEn: "High-Bay LED Warehouse Floodlights",
            targetScenarios: "logistics warehouses, cold storage lighting, factory workshops",
            keyStrengths: "170 lm/W IP66 waterproof with 5-year MeanWell driver warranty",
            keywords: ["led", "lighting", "warehouse", "floodlight", "照明", "灯具"],
            linkedCategories: [],
            enabled: true
          }
        ]
      }
    })
  });
  assert.equal(putRes.response.ok, true);
  assert.equal(putRes.json.letterheadSynced, true, "应同步创建或更新默认单据抬头");

  // 普通业务员应当能只读获取公司与产品基座
  const salesReadRes = await request("/api/business-context", {
    headers: { authorization: salesAuth }
  });
  assert.equal(salesReadRes.response.ok, true);
  assert.equal(salesReadRes.json.canManage, false);
  assert.equal(
    ((salesReadRes.json.profile as { companyName?: string }).companyName || ""),
    "NovaFlow Industrial Co."
  );

  // 2. 分场景按需路由与预算硬帽验证（绝不串线 + 严格控字数）
  const solarWa = await buildTeamBusinessContext(sales.teamId, {
    scene: "whatsapp",
    target: {
      company: "SunGrid Photovoltaic Contracting LLC",
      country: "UAE",
      business: "Rooftop solar PV installation & aluminum rail mounting EPC"
    }
  });
  assert.ok(solarWa.usedChars <= BUSINESS_CONTEXT_SCENE_BUDGETS.whatsapp, `WhatsApp 上下文超出预算: ${solarWa.usedChars}`);
  assert.equal(solarWa.matchedLines[0]?.line.id, "pl_solar", "光伏客户必须命中光伏产品线");
  assert.equal(solarWa.promptBlock.includes("Butterfly Valves"), false, "WhatsApp 场景不得混入不相关的阀门产品线");

  const valveEmail = await buildTeamBusinessContext(sales.teamId, {
    scene: "email",
    target: {
      company: "Rhein Water Treatment GmbH",
      country: "Germany",
      business: "Municipal water treatment piping & stainless valve procurement"
    }
  });
  assert.ok(valveEmail.usedChars <= BUSINESS_CONTEXT_SCENE_BUDGETS.email, `Email 上下文超出预算: ${valveEmail.usedChars}`);
  assert.equal(valveEmail.matchedLines[0]?.line.id, "pl_valves", "水处理客户必须命中阀门产品线");
  assert.ok(valveEmail.matchedProductsEnglish.includes("Stainless Steel Industrial Ball & Butterfly Valves"));

  const researchCtx = await buildTeamBusinessContext(sales.teamId, {
    scene: "research",
    target: {
      company: "Helios Solar UAE",
      country: "UAE",
      business: "Solar PV contractor"
    }
  });
  assert.ok(researchCtx.usedChars <= BUSINESS_CONTEXT_SCENE_BUDGETS.research, `Research 上下文超出预算: ${researchCtx.usedChars}`);
  assert.ok(researchCtx.catalogIndexLines.length === 3, "背调应包含全部 3 条产品线紧凑索引");

  // 3. 验证四大 CLI 提示词构造器均已注入我方公司与产品线
  const researchPrompt = buildResearchCliPrompt({
    entityType: "lead",
    company: "Helios Solar UAE",
    country: "UAE",
    business: "Solar PV contractor",
    facts: [],
    contacts: [],
    sources: [],
    ourBusinessContext: {
      companyName: researchCtx.profile.companyName,
      website: researchCtx.profile.website,
      productCatalogLines: researchCtx.catalogIndexLines,
      matchedLineSummary: researchCtx.matchedLineSummary,
      promptBlock: researchCtx.promptBlock
    }
  });
  assert.ok(researchPrompt.includes("ourCompanyAndProducts"), "CLI 背调提示词必须包含 ourCompanyAndProducts");
  assert.ok(researchPrompt.includes("Never claim our product catalog was not provided"), "CLI 背调提示词必须明确禁止声称未提供产品目录");
  assert.ok(researchPrompt.includes("Aluminum Solar Mounting Brackets"), "CLI 背调提示词必须包含我方产品线");

  const lfind = lfindPrompt({
    goal: "find solar EPC contractors in UAE",
    productKeywords: "solar mounting rails",
    countries: "UAE",
    industry: "Solar Energy",
    customerType: "EPC",
    excludeKeywords: "",
    limit: 5
  }, "codex", researchCtx.promptBlock);
  assert.ok(lfind.includes("ourBusinessFoundation"), "Lfind 提示词必须注入我方业务基座");

  const acqPrompt = buildAcquisitionCliPrompt({
    goal: "solar EPC",
    productKeywords: "solar mounting",
    countries: "UAE",
    industry: "Solar",
    customerType: "Contractor",
    excludeKeywords: "",
    limit: 5,
    ourBusinessContext: researchCtx.promptBlock
  });
  assert.ok(acqPrompt.includes("ourBusinessFoundation"), "CLI 获客提示词必须注入我方业务基座");

  const tenderPrompt = buildTenderDailyCliPrompt({
    reportDate: "2026-12-03",
    companyName: "NovaFlow Industrial Co.",
    productSummary: "Solar mounting brackets",
    regions: "UAE",
    focusNote: "",
    ourBusinessContext: researchCtx.promptBlock
  });
  assert.ok(tenderPrompt.includes("ourBusinessContext"), "竞标日报提示词必须注入我方业务基座");

  // 4. 验证预览与产品目录派生接口（含 6 条产品线完整保留、停用词边界与脏占位清洗）
  const previewRes = await request("/api/business-context/preview", {
    method: "POST",
    headers: { authorization: salesAuth },
    body: JSON.stringify({
      scene: "whatsapp",
      targetText: "Warehouse high-bay LED lighting upgrade in Egypt"
    })
  });
  assert.equal(previewRes.response.ok, true);
  const matched = previewRes.json.matchedLines as Array<{ id: string; targetScenarios?: string; matchedTerms?: string[] }>;
  assert.equal(matched[0]?.id, "pl_led", "LED 仓库客户预览必须命中 LED 照明产品线");
  assert.equal(matched.length, 3, "预览应返回全部 3 条产品线，方便前端点击切换");
  assert.ok(matched.every((item) => typeof item.targetScenarios === "string"), "预览产品线应携带 targetScenarios 供点击试测");
  assert.equal(
    matched.some((item) => (item.matchedTerms || []).includes("in")),
    false,
    "停用介词 in 不得进入命中词误命中其他产品线"
  );

  // 验证 6 条产品线在 research(2200) 场景下全部分级保留，不再截断第 3-6 条与 ICP/排除行业
  const sixLinesPreview = await request("/api/business-context/preview", {
    method: "POST",
    headers: { authorization: salesAuth },
    body: JSON.stringify({
      scene: "research",
      targetText: "Solar PV mounting rail distributor in Egypt",
      draftAiContext: {
        elevatorPitch: "ISO certified industrial manufacturer exporting 6 specialized product lines worldwide.",
        coreAdvantages: ["ISO 9001 & CE certified", "TÜV audited factory", "Custom engineering support"],
        idealCustomerProfile: "Solar EPC contractors, utilities, and industrial plant builders",
        excludedIndustries: "None specified in input data",
        productLines: [
          { id: "l1", nameZh: "光伏支架", nameEn: "Solar Mounting Systems", targetScenarios: "Solar EPC contractors", keyStrengths: "TUV wind-load", keywords: ["solar", "pv"], linkedCategories: [], enabled: true },
          { id: "l2", nameZh: "工业阀门", nameEn: "Industrial Valves", targetScenarios: "Water treatment pipelines", keyStrengths: "SS316L body", keywords: ["valve"], linkedCategories: [], enabled: true },
          { id: "l3", nameZh: "LED照明", nameEn: "Warehouse LED Lights", targetScenarios: "Warehouse cold storage lighting", keyStrengths: "IP66 170lm/W", keywords: ["led"], linkedCategories: [], enabled: true },
          { id: "l4", nameZh: "冷链冷柜", nameEn: "Commercial Cold-Chain Chillers", targetScenarios: "Supermarkets and food cold storage", keyStrengths: "Low noise", keywords: ["chiller"], linkedCategories: [], enabled: true },
          { id: "l5", nameZh: "电缆桥架", nameEn: "Galvanized Cable Trays", targetScenarios: "Power substations and commercial buildings", keyStrengths: "Hot-dip zinc", keywords: ["cable"], linkedCategories: [], enabled: true },
          { id: "l6", nameZh: "储能机柜", nameEn: "Outdoor BESS Battery Cabinets", targetScenarios: "Telecom towers and microgrid stations", keyStrengths: "IP55 thermal", keywords: ["battery"], linkedCategories: [], enabled: true }
        ]
      }
    })
  });
  assert.equal(sixLinesPreview.response.ok, true);
  const sixPrompt = String(sixLinesPreview.json.promptBlock || "");
  for (const label of ["1. 光伏支架", "2. 工业阀门", "3. LED照明", "4. 冷链冷柜", "5. 电缆桥架", "6. 储能机柜", "目标客户画像(ICP)"]) {
    assert.ok(sixPrompt.includes(label), `AI 背调上下文应完整保留 ${label}，实际：\n${sixPrompt}`);
  }
  assert.equal(sixPrompt.includes("None specified in input data"), false, "脏占位语应自动被清空");

  const preprocessRes = await request("/api/business-context/preprocess", {
    method: "POST",
    headers: { authorization: managerAuth },
    body: JSON.stringify({})
  });
  assert.equal(preprocessRes.response.ok, true);

  // 5. 验证 WhatsApp 破冰命中匹配产品线，且不再出现硬编码粉末涂料词
  const ledLead = createLeadFromSource(sales, {
    company: "Dune Cold Storage & Logistics LLC",
    contact: "Tariq Mansoor",
    country: "UAE",
    email: "tariq@dunecold.example",
    phone: "",
    whatsapp: "+971501234567",
    wechat: "",
    source: "官网探测",
    intent: "高",
    stage: "新线索",
    estimatedAmount: 0,
    nextFollowAt: "",
    remark: "Warehouse high-bay LED floodlights lighting project",
    inquiryContent: "",
    sourceType: "outbound",
    sourceChannel: "website",
    sourceCampaign: "",
    externalId: "",
    sourceUrl: "https://dunecold.example"
  });
  const iceRes = await request(`/api/whatsapp/entities/lead/${encodeURIComponent(ledLead.lead.id)}/icebreaker`, {
    method: "POST",
    headers: { authorization: salesAuth },
    body: "{}"
  });
  assert.equal(iceRes.response.ok, true);
  const iceMsg = String(iceRes.json.message || "");
  assert.ok(iceMsg.includes("High-Bay LED") || iceMsg.includes("NovaFlow"), `破冰应引用匹配到的 LED 产品线或公司名: ${iceMsg}`);
  assert.equal(/coating|resin|color chart/i.test(iceMsg), false, `非涂料行业不得再出现硬编码涂料词: ${iceMsg}`);

  // 6. 验证从 store.products 自动聚类派生产品线
  store.products.unshift({
    id: "prod_test_valve_1",
    nameZh: "卫生级不锈钢蝶阀",
    nameEn: "Sanitary Stainless Steel Butterfly Valve",
    model: "NF-BV316",
    category: "不锈钢阀门",
    unit: "pcs",
    price: 48,
    currency: "USD",
    hsCode: "84818040",
    descriptionZh: "食品与水处理管路适用",
    descriptionEn: "For food & water treatment pipelines",
    tags: ["SS316L", "valve"],
    imageUrl: "",
    ownerId: sales.id,
    teamId: sales.teamId,
    updatedAt: new Date().toISOString()
  });
  const derived = deriveProductLinesFromCatalog(sales.teamId);
  assert.ok(derived.some((line) => line.linkedCategories.includes("不锈钢阀门")), "应按产品目录分类派生产品线");

  // 7. 验证重复 productLines[].id 会自动去重
  const deduped = sanitizeTeamBusinessAiContext({
    productLines: [
      { id: "pl_default_summary", nameZh: "产品线 A", nameEn: "Line A", targetScenarios: "Scenario A" },
      { id: "pl_default_summary", nameZh: "产品线 B", nameEn: "Line B", targetScenarios: "Scenario B" }
    ]
  }, sales.id);
  assert.equal(deduped.productLines.length, 2);
  assert.notEqual(deduped.productLines[0]!.id, deduped.productLines[1]!.id, "重复产品线 ID 必须自动去重");

  console.log("business-context-test passed");
} finally {
  store.companyProfiles = originalCompanyProfiles;
  store.products = originalProducts;
  store.leads = originalLeads;
  store.documentLetterheads = originalLetterheads;
  await writeTeamBusinessAiContext(sales.teamId, {
    elevatorPitch: "",
    companyIntro: "",
    coreAdvantages: [],
    targetMarkets: "",
    idealCustomerProfile: "",
    excludedIndustries: "",
    tonePreference: "",
    productLines: [],
    updatedBy: "",
    updatedAt: ""
  });
  server.close();
}
