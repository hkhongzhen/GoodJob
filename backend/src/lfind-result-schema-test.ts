import assert from "node:assert/strict";
import { lfindPrompt, lfindResultSchema } from "./routes/lead-finder.js";

// summary 是对象：原样通过。
const asObject = lfindResultSchema.parse({ summary: { target: "powder coating", accepted: 3 }, opportunities: [] });
assert.equal(asObject.summary.target, "powder coating");
assert.equal(asObject.summary.accepted, 3);

// CLI 把 summary 写成一句话：不能让整份结果作废，文字按本次目标收下。
const asText = lfindResultSchema.parse({
  summary: "找到 16 家有自有粉末喷涂线的美国工厂",
  opportunities: [{ company: "Acme Coating", website: "https://acme.example.test" }]
});
assert.equal(asText.summary.target, "找到 16 家有自有粉末喷涂线的美国工厂");
assert.equal(asText.summary.accepted, 0);
assert.equal(asText.opportunities.length, 1);

// 缺省 summary 仍然可用；其他类型仍应报错（不放过真正的乱格式）。
assert.deepEqual(lfindResultSchema.parse({ opportunities: [] }).summary.markets, []);
assert.throws(() => lfindResultSchema.parse({ summary: 42, opportunities: [] }));

// 来源枚举别名收敛、百分比置信度、字符串计数与版本归一（不因单个字段标签判死整批）
const aliased = lfindResultSchema.parse({
  version: "1.0",
  summary: { target: "Thailand factories", rawFound: "20", accepted: "20", skipped: 5 },
  opportunities: [{
    company: "Thai Coating Co., Ltd.",
    confidence: "85%",
    qualification: "maybe",
    searchReport: {
      sourceAuthenticity: "registry",
      checkedSources: [
        { url: "https://thai.example.com", title: "Site", authenticity: "official_website", verifiedFields: ["website"], finding: "" }
      ],
      contactFinding: { status: "confirmed", value: "sales@thai.example.com" }
    }
  }],
  skipped: 5
});
assert.equal(aliased.version, "goodjob-lfind-v1");
assert.equal(aliased.summary.rawFound, 20);
assert.equal(aliased.opportunities[0].confidence, 85);
assert.equal(aliased.opportunities[0].qualification, "review_needed");
assert.equal(aliased.opportunities[0].searchReport?.sourceAuthenticity, "official_confirmed");
assert.equal(aliased.opportunities[0].searchReport?.checkedSources[0].authenticity, "official");
assert.equal(aliased.opportunities[0].searchReport?.contactFinding.status, "source_confirmed");

// Codex CLI 提示词必须内联契约并允许直接使用内置 web_search（不要求 $lfind 或 goodjob_browser）
const codexPrompt = lfindPrompt({
  goal: "Thailand powder coating factories",
  productKeywords: "powder coating line",
  countries: "Thailand",
  industry: "",
  customerType: "",
  excludeKeywords: "",
  sources: [],
  useAi: false,
  limit: 10
}, "codex");
assert.ok(codexPrompt.includes("Result contract goodjob-lfind-v1"), "Codex 提示词必须内联结果契约");
assert.ok(codexPrompt.includes("live web_search"), "Codex 提示词必须引导直接使用 live web_search");
assert.ok(!codexPrompt.includes("This environment has no built-in web search"), "Codex 提示词不得声称环境无内置联网搜索");

console.log("Lfind result schema tests passed");
