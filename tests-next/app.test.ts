import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { classifyCommentSentiment } from "../lib/comment-sentiment";
import { formatDecimal, formatPercent } from "../lib/format";

describe("formatage des indicateurs français", () => {
  it("affiche les pourcentages et positions à une décimale avec une virgule", () => {
    assert.equal(formatPercent(0.027), "2,7 %");
    assert.equal(formatDecimal(8.95025287028308), "9,0");
  });
});

let directory = "";
let databasePath = "";
let supabaseDatabaseUrl: string | undefined;
let originalFetch: typeof fetch;
const originalAuthEnv: Record<string, string | undefined> = {};
const authUsers = new Map<string, { id: string; email: string; password: string }>();
let authUserSequence = 0;
let service: typeof import("../lib/service");
let security: typeof import("../lib/security");
let workflows: typeof import("../lib/workflows");
let database: typeof import("../lib/db");
let route: typeof import("../app/api/[...path]/route");
let adminId = 0;
let managerId = 0;
let viewerId = 0;

describe("analyse locale du sentiment des commentaires", () => {
  it("distingue les retours positifs, négatifs et neutres", () => {
    assert.equal(classifyCommentSentiment("Merci, équipe excellente et très gentille !"), "positive");
    assert.equal(classifyCommentSentiment("Service décevant, attente longue et problème de réservation."), "negative");
    assert.equal(classifyCommentSentiment("Bonjour, pouvez-vous préciser les horaires ?"), "neutral");
    assert.equal(classifyCommentSentiment("Voici l’appartement qu’il manque à votre liste."), "positive");
  });

  it("inverse le sens d’un terme après une négation proche", () => {
    assert.equal(classifyCommentSentiment("Je ne suis pas satisfait."), "negative");
    assert.equal(classifyCommentSentiment("Pas de problème, c’était parfait."), "positive");
    assert.equal(classifyCommentSentiment("Je ne recommande pas ce service."), "negative");
    assert.equal(classifyCommentSentiment("Pas mal du tout !"), "positive");
    assert.equal(classifyCommentSentiment("No problem, great service."), "positive");
    assert.equal(classifyCommentSentiment("Les chambres sont excellentes et les équipes accueillantes."), "positive");
    assert.equal(classifyCommentSentiment("Aucun problème et service parfait."), "positive");
    assert.equal(classifyCommentSentiment("Not only excellent but also helpful."), "positive");
  });

  it("ne laisse pas une négation déborder sur une phrase suivante et neutralise les avis mitigés", () => {
    assert.equal(classifyCommentSentiment("Pas satisfait. Le personnel est très gentil."), "neutral");
    assert.equal(classifyCommentSentiment("Accueil excellent, mais service lent."), "neutral");
    assert.equal(classifyCommentSentiment("Merci de confirmer les horaires."), "neutral");
    assert.equal(classifyCommentSentiment("La réservation est compliquée et le personnel est désagréable."), "negative");
    assert.equal(classifyCommentSentiment("Nous sommes en attente de votre réponse."), "neutral");
    assert.equal(classifyCommentSentiment("Une attente interminable et un service pénible."), "negative");
    assert.equal(classifyCommentSentiment("Chers clients, merci de confirmer les horaires."), "neutral");
    assert.equal(classifyCommentSentiment("Le tarif est trop cher."), "negative");
  });
});

describe("génération de contenu IA", () => {
  it("retire le formatage Markdown du texte destiné à Facebook", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.GROQ_API_KEY;
    const originalFetchForTest = globalThis.fetch;
    process.env.AI_PROVIDER = "groq";
    process.env.GROQ_API_KEY = "test-groq-key";
    globalThis.fetch = (async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      assert.match(request.messages[0].content, /texte brut.*sans Markdown.*URL en clair/u);
      return Response.json({ choices: [{ message: { content: "**Séjour accueillant** à [cabalou.net](https://cabalou.net)\n\n#Gabon *#Cabalou*" } }] });
    }) as typeof fetch;
    try {
      const { generateContent } = await import("../lib/integrations");
      const generated = await generateContent({
        channel: "facebook", objective: "Présenter un logement", tone: "Chaleureux",
        audience: "", brief: "", facts: [],
      });
      assert.equal(generated.body, "Séjour accueillant à https://cabalou.net\n\n#Gabon #Cabalou");
      assert.doesNotMatch(generated.body, /[*_[\]]/u);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = originalApiKey;
    }
  });

  it("utilise le fournisseur Groq sélectionné pour créer un brouillon", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalGroqKey = process.env.GROQ_API_KEY;
    const originalGroqModel = process.env.GROQ_MODEL;
    const originalFetchForTest = globalThis.fetch;
    let requestUrl = "";
    let requestBody: Record<string, unknown> | undefined;
    let authorization = "";
    process.env.AI_PROVIDER = "groq";
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.GROQ_MODEL = "openai/gpt-oss-20b";
    globalThis.fetch = (async (input, init) => {
      requestUrl = String(input);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ choices: [{ message: { content: "Un séjour accueillant vous attend." } }] });
    }) as typeof fetch;
    try {
      const { generateContent } = await import("../lib/integrations");
      const generated = await generateContent({
        channel: "facebook",
        objective: "Présenter un logement",
        tone: "Chaleureux",
        audience: "Familles",
        brief: "",
        facts: ["Logement à Libreville"],
      });
      assert.equal(requestUrl, "https://api.groq.com/openai/v1/chat/completions");
      assert.equal(authorization, "Bearer test-groq-key");
      assert.equal(requestBody?.model, "openai/gpt-oss-20b");
      assert.equal(generated.model, "openai/gpt-oss-20b");
      assert.equal(generated.body, "Un séjour accueillant vous attend.");
      assert.equal(JSON.stringify(requestBody).includes("test-groq-key"), false);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = originalGroqKey;
      if (originalGroqModel === undefined) delete process.env.GROQ_MODEL;
      else process.env.GROQ_MODEL = originalGroqModel;
    }
  });

  it("bascule vers DeepSeek si OpenAI ne peut pas générer le brouillon", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    const originalOpenAiModel = process.env.OPENAI_MODEL;
    const originalGroqKey = process.env.GROQ_API_KEY;
    const originalCabalouDeepseekKey = process.env.cabalou_deepseek_api;
    const originalMaboundzaDeepseekKey = process.env.maboundza_deepseek_api;
    const originalDeepseekModel = process.env.DEEPSEEK_MODEL;
    const originalFetchForTest = globalThis.fetch;
    const requests: { url: string; authorization: string; body: Record<string, unknown> }[] = [];
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    delete process.env.GROQ_API_KEY;
    process.env.cabalou_deepseek_api = "test-cabalou-deepseek-key";
    process.env.maboundza_deepseek_api = "test-maboundza-deepseek-key";
    process.env.DEEPSEEK_MODEL = "deepseek-flash";
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("authorization") ?? "",
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      if (url.startsWith("https://api.openai.com/")) {
        return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 });
      }
      return Response.json({ choices: [{ message: { content: "Un séjour accueillant vous attend." } }] });
    }) as typeof fetch;
    try {
      const { generateContent } = await import("../lib/integrations");
      const generated = await generateContent({
        channel: "facebook",
        objective: "Présenter un logement",
        tone: "Chaleureux",
        audience: "Familles",
        brief: "",
        facts: ["Logement à Libreville"],
      });
      assert.deepEqual(requests.map(({ url }) => url), [
        "https://api.openai.com/v1/chat/completions",
        "https://api.deepseek.com/chat/completions",
      ]);
      assert.deepEqual(requests.map(({ authorization }) => authorization), [
        "Bearer test-openai-key",
        "Bearer test-cabalou-deepseek-key",
      ]);
      assert.equal(requests[1].body.model, "deepseek-flash");
      assert.deepEqual(requests[1].body.thinking, { type: "disabled" });
      assert.equal(generated.model, "deepseek-flash");
      assert.equal(generated.body, "Un séjour accueillant vous attend.");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAiKey;
      if (originalOpenAiModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalOpenAiModel;
      if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = originalGroqKey;
      if (originalCabalouDeepseekKey === undefined) delete process.env.cabalou_deepseek_api;
      else process.env.cabalou_deepseek_api = originalCabalouDeepseekKey;
      if (originalMaboundzaDeepseekKey === undefined) delete process.env.maboundza_deepseek_api;
      else process.env.maboundza_deepseek_api = originalMaboundzaDeepseekKey;
      if (originalDeepseekModel === undefined) delete process.env.DEEPSEEK_MODEL;
      else process.env.DEEPSEEK_MODEL = originalDeepseekModel;
    }
  });

  it("transmet le public visé sans inclure de données personnelles", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalFetchForTest = globalThis.fetch;
    let requestBody: Record<string, unknown> | undefined;
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    process.env.AI_PROVIDER = "openai";
    globalThis.fetch = (async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ choices: [{ message: { content: "Un séjour accueillant vous attend." } }] });
    }) as typeof fetch;
    try {
      const { generateContent } = await import("../lib/integrations");
      const generated = await generateContent({
        channel: "facebook",
        objective: "Présenter un logement",
        tone: "Chaleureux et professionnel",
        audience: "Familles",
        brief: "Mettre en avant les équipements vérifiés.",
        facts: ["Logement à Libreville"],
      });
      assert.equal(generated.body, "Un séjour accueillant vous attend.");
      assert.equal(generated.model, "gpt-test-model");
      const requestMessages = requestBody?.messages as Array<{ content: string }>;
      assert.match(requestMessages.map((message) => message.content).join("\n"), /Public visé : Familles/u);
      assert.match(requestMessages.map((message) => message.content).join("\n"), /Logement à Libreville/u);
      assert.equal(JSON.stringify(requestBody).includes("test-openai-key"), false);
      await assert.rejects(generateContent({
        channel: "facebook",
        objective: "Présenter un logement",
        tone: "Chaleureux",
        audience: "contact@example.com",
        brief: "",
        facts: [],
      }), /semble contenir une coordonnée personnelle/u);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
    }
  });
});

describe("assistant de navigation Cabalou", () => {
  it("répond aux questions générales sans proposer une action dans l’application", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalFetchForTest = globalThis.fetch;
    let requestBody: Record<string, unknown> | undefined;
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    globalThis.fetch = (async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          reply: "La capitale du Japon est Tokyo.",
          action: { type: "none", view: null, content: null, meta_post: null, operation: null },
        }) } }],
      });
    }) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({ message: "Quelle est la capitale du Japon ?" }, "admin");
      assert.equal(result.reply, "La capitale du Japon est Tokyo.");
      assert.equal(result.action.type, "none");
      const messages = requestBody?.messages as Array<{ role: string; content: string }>;
      assert.match(messages[0].content, /toute sorte de questions générales/u);
      assert.match(messages[0].content, /Réponds dans la langue de l’utilisateur/u);
      assert.match(messages[0].content, /raisonnement interne détaillé/u);
      assert.match(messages[0].content, /question de clarification précise/u);
      assert.match(messages[0].content, /ne demande aucune action.*action\.type=none/u);
      assert.match(messages[0].content, /Date du jour au Gabon \(Africa\/Libreville\) : \d{4}-\d{2}-\d{2}/u);
      assert.match(messages[0].content, /Écran actuellement ouvert : Vue d’ensemble/u);
      assert.match(messages[0].content, /Cabalou Marketing OS sert à gérer les brouillons/u);
      assert.match(messages[0].content, /bassin du Congo, et non en Amazonie/u);
      assert.match(messages[0].content, /Résumé SEO disponible/u);
      assert.match(messages[0].content, /Tu ne peux utiliser que les informations de contexte ci-dessus/u);
      assert.equal(requestBody?.max_tokens, 1000);
      const responseFormat = requestBody?.response_format as { json_schema: { schema: { properties: Record<string, unknown> } } };
      const actionProperties = responseFormat.json_schema.schema.properties.action as { properties: Record<string, unknown> };
      const contentProperties = actionProperties.properties.content as { properties: Record<string, unknown> };
      assert.ok(actionProperties.properties.meta_post);
      assert.equal(contentProperties.properties.meta_post, undefined);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
    }
  });

  it("essaie le fournisseur suivant si le premier retourne une action invalide", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    const originalOpenAiModel = process.env.OPENAI_MODEL;
    const originalGroqKey = process.env.GROQ_API_KEY;
    const originalGroqModel = process.env.GROQ_MODEL;
    const originalCabalouDeepseekKey = process.env.cabalou_deepseek_api;
    const originalMaboundzaDeepseekKey = process.env.maboundza_deepseek_api;
    const originalFetchForTest = globalThis.fetch;
    const requestUrls: string[] = [];
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.GROQ_MODEL = "openai/gpt-oss-20b";
    delete process.env.cabalou_deepseek_api;
    delete process.env.maboundza_deepseek_api;
    globalThis.fetch = (async (input) => {
      requestUrls.push(String(input));
      const action = String(input).startsWith("https://api.openai.com/")
        ? null
        : { type: "none", view: null, content: null, meta_post: null, operation: null };
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ reply: "Je peux vous aider.", action }) } }],
      });
    }) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({ message: "Aide-moi" }, "admin");
      assert.equal(result.reply, "Je peux vous aider.");
      assert.equal(result.action.type, "none");
      assert.deepEqual(requestUrls, [
        "https://api.openai.com/v1/chat/completions",
        "https://api.groq.com/openai/v1/chat/completions",
      ]);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAiKey;
      if (originalOpenAiModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalOpenAiModel;
      if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = originalGroqKey;
      if (originalGroqModel === undefined) delete process.env.GROQ_MODEL;
      else process.env.GROQ_MODEL = originalGroqModel;
      if (originalCabalouDeepseekKey === undefined) delete process.env.cabalou_deepseek_api;
      else process.env.cabalou_deepseek_api = originalCabalouDeepseekKey;
      if (originalMaboundzaDeepseekKey === undefined) delete process.env.maboundza_deepseek_api;
      else process.env.maboundza_deepseek_api = originalMaboundzaDeepseekKey;
    }
  });

  it("garde la réponse quand une action facultative de préparation est invalide", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalFetchForTest = globalThis.fetch;
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    globalThis.fetch = (async () => Response.json({
      choices: [{ message: { content: JSON.stringify({
        reply: "Bien sûr. Quel ton souhaites-tu donner au brouillon ?",
        action: {
          type: "prepare_content",
          view: "content",
          content: { title: "Idée", objective: "Présenter", tone: "Chaleureux", audience: "Familles", brief: "", channel: "instagram" },
          meta_post: null,
          operation: null,
        },
      }) } }],
    })) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({ message: "Aide-moi à préparer un brouillon" }, "admin");
      assert.equal(result.reply, "Bien sûr. Quel ton souhaites-tu donner au brouillon ?");
      assert.equal(result.action.type, "none");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
    }
  });

  it("répond à une demande de génération d’image sans rejeter une action inconnue non exécutable", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalFetchForTest = globalThis.fetch;
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    globalThis.fetch = (async () => Response.json({
      choices: [{ message: { content: JSON.stringify({
        reply: "Je ne peux pas créer directement une image ici, mais je peux vous aider à rédiger un prompt.",
        action: { type: "generate_image", view: null, content: null, meta_post: null, operation: null },
      }) } }],
    })) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({ message: "Peux-tu générer une image ?" }, "admin");
      assert.match(result.reply, /ne peux pas créer directement une image/u);
      assert.equal(result.action.type, "none");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
    }
  });

  it("bascule automatiquement vers Groq si OpenAI est limité ou non configuré", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    const originalOpenAiModel = process.env.OPENAI_MODEL;
    const originalGroqKey = process.env.GROQ_API_KEY;
    const originalGroqModel = process.env.GROQ_MODEL;
    const originalFetchForTest = globalThis.fetch;
    const requestUrls: string[] = [];
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.GROQ_MODEL = "openai/gpt-oss-20b";
    globalThis.fetch = (async (input) => {
      requestUrls.push(String(input));
      if (String(input).startsWith("https://api.openai.com/")) {
        return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 });
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          reply: "Je vous accompagne avec Groq.",
          action: { type: "none", view: null, content: null, meta_post: null, operation: null },
        }) } }],
      });
    }) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({ message: "Aide-moi" }, "admin");
      assert.deepEqual(requestUrls, [
        "https://api.openai.com/v1/chat/completions",
        "https://api.groq.com/openai/v1/chat/completions",
      ]);
      assert.equal(result.reply, "Je vous accompagne avec Groq.");

      requestUrls.length = 0;
      delete process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_MODEL;
      const unconfiguredResult = await chatWithSiteAssistant({ message: "Encore de l’aide" }, "admin");
      assert.deepEqual(requestUrls, ["https://api.groq.com/openai/v1/chat/completions"]);
      assert.equal(unconfiguredResult.reply, "Je vous accompagne avec Groq.");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAiKey;
      if (originalOpenAiModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalOpenAiModel;
      if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = originalGroqKey;
      if (originalGroqModel === undefined) delete process.env.GROQ_MODEL;
      else process.env.GROQ_MODEL = originalGroqModel;
    }
  });

  it("essaie les deux clés DeepSeek en cascade après l’échec du fournisseur principal", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    const originalOpenAiModel = process.env.OPENAI_MODEL;
    const originalGroqKey = process.env.GROQ_API_KEY;
    const originalCabalouDeepseekKey = process.env.cabalou_deepseek_api;
    const originalMaboundzaDeepseekKey = process.env.maboundza_deepseek_api;
    const originalDeepseekModel = process.env.DEEPSEEK_MODEL;
    const originalFetchForTest = globalThis.fetch;
    const requests: { url: string; authorization: string; body: Record<string, unknown> }[] = [];
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    delete process.env.GROQ_API_KEY;
    process.env.cabalou_deepseek_api = "test-cabalou-deepseek-key";
    process.env.maboundza_deepseek_api = "test-maboundza-deepseek-key";
    process.env.DEEPSEEK_MODEL = "deepseek-flash";
    globalThis.fetch = (async (input, init) => {
      requests.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization") ?? "",
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      if (requests.length < 3) return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 });
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        reply: "Je vous accompagne avec DeepSeek.",
        action: { type: "none", view: null, content: null, meta_post: null, operation: null },
      }) } }] });
    }) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({ message: "Aide-moi" }, "admin");
      assert.deepEqual(requests.map(({ url }) => url), [
        "https://api.openai.com/v1/chat/completions",
        "https://api.deepseek.com/chat/completions",
        "https://api.deepseek.com/chat/completions",
      ]);
      assert.deepEqual(requests.map(({ authorization }) => authorization), [
        "Bearer test-openai-key",
        "Bearer test-cabalou-deepseek-key",
        "Bearer test-maboundza-deepseek-key",
      ]);
      assert.equal(requests[1].body.model, "deepseek-flash");
      assert.deepEqual(requests[1].body.thinking, { type: "disabled" });
      assert.deepEqual(requests[1].body.response_format, { type: "json_object" });
      assert.equal(result.reply, "Je vous accompagne avec DeepSeek.");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAiKey;
      if (originalOpenAiModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalOpenAiModel;
      if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = originalGroqKey;
      if (originalCabalouDeepseekKey === undefined) delete process.env.cabalou_deepseek_api;
      else process.env.cabalou_deepseek_api = originalCabalouDeepseekKey;
      if (originalMaboundzaDeepseekKey === undefined) delete process.env.maboundza_deepseek_api;
      else process.env.maboundza_deepseek_api = originalMaboundzaDeepseekKey;
      if (originalDeepseekModel === undefined) delete process.env.DEEPSEEK_MODEL;
      else process.env.DEEPSEEK_MODEL = originalDeepseekModel;
    }
  });

  it("utilise Groq sélectionné sans exposer les erreurs du fournisseur", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalGroqKey = process.env.GROQ_API_KEY;
    const originalGroqModel = process.env.GROQ_MODEL;
    const originalFetchForTest = globalThis.fetch;
    let requestUrl = "";
    let requestBody: Record<string, unknown> | undefined;
    process.env.AI_PROVIDER = "groq";
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.GROQ_MODEL = "openai/gpt-oss-20b";
    globalThis.fetch = (async (input, init) => {
      requestUrl = String(input);
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          reply: "J’ouvre les contenus après votre confirmation.",
          action: { type: "navigate", view: "content", content: null, meta_post: null, operation: null },
        }) } }],
      });
    }) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({ message: "Ouvre les contenus" }, "admin");
      assert.equal(requestUrl, "https://api.groq.com/openai/v1/chat/completions");
      assert.equal(result.action.view, "content");
      assert.equal(requestBody?.model, "openai/gpt-oss-20b");
      assert.equal((requestBody?.response_format as Record<string, unknown>)?.type, "json_object");
      assert.equal(JSON.stringify(requestBody).includes("test-groq-key"), false);
      globalThis.fetch = (async () => Response.json({
        error: { code: "rate_limit_exceeded" },
      }, { status: 429 })) as typeof fetch;
      await assert.rejects(chatWithSiteAssistant({ message: "Aide-moi" }, "admin"), /Je ne peux pas répondre pour le moment/u);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = originalGroqKey;
      if (originalGroqModel === undefined) delete process.env.GROQ_MODEL;
      else process.env.GROQ_MODEL = originalGroqModel;
    }
  });

  it("prépare une publication Meta dans la veille sans la publier avant confirmation", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalFetchForTest = globalThis.fetch;
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    globalThis.fetch = (async () => Response.json({
      choices: [{ message: { content: JSON.stringify({
        reply: "J’ai préparé le texte dans Veille Meta. Relisez-le avant de publier.",
        action: {
          type: "prepare_meta_post",
          view: "comments",
          content: null,
          meta_post: { message: "Bienvenue chez Cabalou pour votre prochain séjour." },
          operation: null,
        },
      }) } }],
    })) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({
        message: "Ouvre la veille Meta et prépare une publication pour Cabalou.",
      }, "admin");
      assert.equal(result.action.type, "prepare_meta_post");
      assert.equal(result.action.view, "comments");
      assert.equal(result.action.meta_post?.message, "Bienvenue chez Cabalou pour votre prochain séjour.");
      assert.equal(result.action.operation, null);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
    }
  });

  it("propose uniquement une navigation autorisée et refuse les données personnelles", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalFetchForTest = globalThis.fetch;
    let requestBody: Record<string, unknown> | undefined;
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    process.env.AI_PROVIDER = "openai";
    globalThis.fetch = (async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          reply: "Je vous propose d’ouvrir la bibliothèque de contenus.",
          action: { type: "navigate", view: "content", content: null, meta_post: null, operation: null },
        }) } }],
      });
    }) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({
        message: "Ouvre les contenus",
        current_view: "dashboard",
        conversation: [],
      }, "operator");
      assert.equal(result.action.type, "navigate");
      assert.equal(result.action.view, "content");
      const messages = requestBody?.messages as Array<{ role: string; content: string }>;
      assert.match(messages[0].content, /N’affirme pas avoir consulté d’autres données en temps réel/u);
      assert.deepEqual(requestBody?.response_format && (requestBody.response_format as Record<string, unknown>).type, "json_schema");
      await assert.rejects(chatWithSiteAssistant({
        message: "Prépare une réponse pour client@example.com",
        conversation: [],
      }, "operator"), /Ne transmettez pas de coordonnées/u);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
    }
  });

  it("convertit une proposition open en navigation vers la page autorisée", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalFetchForTest = globalThis.fetch;
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    process.env.AI_PROVIDER = "openai";
    globalThis.fetch = (async () => Response.json({
      choices: [{ message: { content: JSON.stringify({
        reply: "J’ouvre Veille Meta.",
        action: { type: "open", view: "comments", content: null, meta_post: null, operation: null },
      }) } }],
    })) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({ message: "Ouvre la veille Meta" }, "admin");
      assert.equal(result.action.type, "navigate");
      assert.equal(result.action.view, "comments");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
    }
  });

  it("refuse une navigation vers les pages réservées à un administrateur", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalFetchForTest = globalThis.fetch;
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    process.env.AI_PROVIDER = "openai";
    globalThis.fetch = (async () => Response.json({
      choices: [{ message: { content: JSON.stringify({
        reply: "Ouvrons la gestion des utilisateurs.",
        action: { type: "navigate", view: "users", content: null, meta_post: null, operation: null },
      }) } }],
    })) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      await assert.rejects(chatWithSiteAssistant({ message: "Ouvre les utilisateurs" }, "operator"), /action.*incompatible/u);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
    }
  });

  it("propose une opération précise et la refuse si le rôle ne l’autorise pas", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalFetchForTest = globalThis.fetch;
    let responseCount = 0;
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    process.env.AI_PROVIDER = "openai";
    globalThis.fetch = (async () => {
      responseCount += 1;
      const operation = responseCount === 1 ? {
        method: "POST",
        path: "/api/posts",
        summary: "Créer un brouillon Facebook",
        payload_json: JSON.stringify({
          title: "Séjour à Libreville",
          channel: "facebook",
          body: "Découvrez notre logement.",
          destination_url: "https://cabalou.net/",
        }),
      } : responseCount === 2 ? {
        method: "PATCH",
        path: "/api/users/1",
        summary: "Modifier un compte",
        payload_json: JSON.stringify({ display_name: "Administrateur" }),
      } : responseCount === 3 ? {
        method: "POST",
        path: "/api/users",
        summary: "Créer un compte utilisateur",
        payload_json: "{}",
      } : {
        method: "POST",
        path: "/api/meta/comments/123456_789/reply",
        summary: "Répondre au commentaire Meta",
        payload_json: JSON.stringify({ message: "Merci pour votre retour." }),
      };
      return Response.json({
      choices: [{ message: { content: JSON.stringify({
        reply: "Je propose de créer ce brouillon. Confirmez pour l’enregistrer.",
        action: { type: "execute", view: null, content: null, meta_post: null, operation },
      }) } }],
      });
    }) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      const result = await chatWithSiteAssistant({ message: "Enregistre un brouillon Facebook : Séjour à Libreville" }, "admin");
      assert.equal(result.action.type, "execute");
      assert.equal(result.action.operation?.path, "/api/posts");
      assert.equal(result.action.operation?.method, "POST");
      assert.equal(result.action.operation?.summary, "Créer un brouillon Facebook");
      await assert.rejects(
        chatWithSiteAssistant({ message: "Modifie un utilisateur" }, "operator"),
        /pas disponible pour votre rôle/u,
      );
      const createUser = await chatWithSiteAssistant({ message: "Ouvre la création d’un compte" }, "admin");
      assert.equal(createUser.action.type, "execute");
      assert.equal(createUser.action.operation?.path, "/api/users");
      assert.deepEqual(createUser.action.operation?.payload, {});
      const metaReply = await chatWithSiteAssistant({ message: "Réponds au commentaire 123456_789" }, "admin");
      assert.equal(metaReply.action.operation?.path, "/api/meta/comments/123456_789/reply");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
    }
  });

  it("masque les détails techniques lorsque la cascade OpenAI échoue", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalModel = process.env.OPENAI_MODEL;
    const originalGroqKey = process.env.GROQ_API_KEY;
    const originalFetchForTest = globalThis.fetch;
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_MODEL = "gpt-test-model";
    process.env.AI_PROVIDER = "openai";
    delete process.env.GROQ_API_KEY;
    globalThis.fetch = (async () => Response.json({
      error: { code: "insufficient_quota", message: "provider detail" },
    }, { status: 429 })) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      await assert.rejects(
        chatWithSiteAssistant({ message: "Aide-moi" }, "admin"),
        /Je ne peux pas répondre pour le moment/u,
      );
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
      if (originalModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalModel;
      if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = originalGroqKey;
    }
  });

  it("ne révèle pas le refus DeepSeek à l’utilisateur", async () => {
    const originalProvider = process.env.AI_PROVIDER;
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    const originalOpenAiModel = process.env.OPENAI_MODEL;
    const originalGroqKey = process.env.GROQ_API_KEY;
    const originalCabalouDeepseekKey = process.env.cabalou_deepseek_api;
    const originalMaboundzaDeepseekKey = process.env.maboundza_deepseek_api;
    const originalFetchForTest = globalThis.fetch;
    process.env.AI_PROVIDER = "openai";
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_MODEL;
    delete process.env.GROQ_API_KEY;
    process.env.cabalou_deepseek_api = "test-cabalou-deepseek-key";
    delete process.env.maboundza_deepseek_api;
    globalThis.fetch = (async () => Response.json({
      error: { code: "model_not_found", message: "provider detail" },
    }, { status: 403 })) as typeof fetch;
    try {
      const { chatWithSiteAssistant } = await import("../lib/site-assistant");
      await assert.rejects(
        chatWithSiteAssistant({ message: "Aide-moi" }, "admin"),
        /Je ne peux pas répondre pour le moment/u,
      );
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = originalProvider;
      if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAiKey;
      if (originalOpenAiModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = originalOpenAiModel;
      if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = originalGroqKey;
      if (originalCabalouDeepseekKey === undefined) delete process.env.cabalou_deepseek_api;
      else process.env.cabalou_deepseek_api = originalCabalouDeepseekKey;
      if (originalMaboundzaDeepseekKey === undefined) delete process.env.maboundza_deepseek_api;
      else process.env.maboundza_deepseek_api = originalMaboundzaDeepseekKey;
    }
  });
});

describe("édition des commentaires Meta", () => {
  it("envoie le nouveau texte au commentaire avec le jeton de Page", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    const graphRequests: Array<{ url: string; init?: RequestInit }> = [];
    let commentAuthorId = "123456";
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input, init) => {
      const requestUrl = String(input);
      graphRequests.push({ url: requestUrl, init });
      if (requestUrl.includes("?fields=")) {
        return Response.json({ id: "123456_789", from: { id: commentAuthorId } });
      }
      return Response.json({ success: true });
    }) as typeof fetch;
    try {
      const { editMetaComment } = await import("../lib/integrations");
      assert.deepEqual(await editMetaComment("123456_789", "Texte corrigé"), { id: "123456_789" });
      assert.equal(graphRequests.length, 2);
      assert.equal(graphRequests[0].url, "https://graph.facebook.com/v27.0/123456_789?fields=id%2Cfrom%7Bid%7D");
      assert.equal(graphRequests[1].url, "https://graph.facebook.com/v27.0/123456_789");
      assert.equal(graphRequests[1].init?.method, "POST");
      assert.equal(new URLSearchParams(String(graphRequests[1].init?.body)).get("message"), "Texte corrigé");
      commentAuthorId = "987654";
      await assert.rejects(editMetaComment("123456_789", "Ne pas modifier"), /Seuls les commentaires publiés par la Page Cabalou/);
      assert.equal(graphRequests.length, 3);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });
});

describe("publication de médias Meta", () => {
  it("publie plusieurs photos comme un album avec une seule légende", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    const graphRequests: Array<{ url: string; init?: RequestInit }> = [];
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input, init) => {
      const requestUrl = String(input);
      graphRequests.push({ url: requestUrl, init });
      if (requestUrl.endsWith("/photos")) {
        return Response.json({ id: `photo-${graphRequests.length}` });
      }
      return Response.json({ id: "album-post-123" });
    }) as typeof fetch;
    try {
      const { publishMetaPageMedia } = await import("../lib/integrations");
      assert.deepEqual(await publishMetaPageMedia("Album de photos", [
        { name: "un.jpg", type: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff]) },
        { name: "deux.png", type: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
      ]), { id: "album-post-123" });
      assert.equal(graphRequests.length, 3);
      assert.equal(graphRequests[0].url, "https://graph.facebook.com/v27.0/123456/photos");
      assert.equal(graphRequests[1].url, "https://graph.facebook.com/v27.0/123456/photos");
      assert.equal(graphRequests[2].url, "https://graph.facebook.com/v27.0/123456/feed");
      for (const upload of graphRequests.slice(0, 2)) {
        assert.equal((upload.init?.body as FormData).get("published"), "false");
      }
      const album = graphRequests[2].init?.body as FormData;
      assert.equal(album.get("message"), "Album de photos");
      assert.deepEqual(JSON.parse(String(album.get("attached_media[0]"))), { media_fbid: "photo-1" });
      assert.deepEqual(JSON.parse(String(album.get("attached_media[1]"))), { media_fbid: "photo-2" });
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("programme un album photo avec des téléversements temporaires et les paramètres Meta requis", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    const graphRequests: Array<{ url: string; init?: RequestInit }> = [];
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input, init) => {
      const requestUrl = String(input);
      graphRequests.push({ url: requestUrl, init });
      if (requestUrl.endsWith("/photos")) return Response.json({ id: `scheduled-photo-${graphRequests.length}` });
      return Response.json({ id: "scheduled-album-123" });
    }) as typeof fetch;
    try {
      const scheduledAt = new Date(Date.now() + 10 * 60_000 + 5_000).toISOString();
      const { publishMetaPageMedia } = await import("../lib/integrations");
      assert.deepEqual(await publishMetaPageMedia("Album programmé", [
        { name: "un.jpg", type: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff]) },
        { name: "deux.png", type: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
      ], scheduledAt), {
        id: "scheduled-album-123",
        scheduled_publish_time: new Date(Math.floor(Date.parse(scheduledAt) / 1000) * 1000).toISOString(),
      });
      for (const upload of graphRequests.slice(0, 2)) {
        const form = upload.init?.body as FormData;
        assert.equal(form.get("published"), "false");
        assert.equal(form.get("temporary"), "true");
      }
      const scheduledPost = graphRequests[2].init?.body as FormData;
      assert.equal(scheduledPost.get("published"), "false");
      assert.equal(scheduledPost.get("scheduled_publish_time"), String(Math.floor(Date.parse(scheduledAt) / 1000)));
      assert.equal(scheduledPost.get("unpublished_content_type"), "SCHEDULED");
      assert.deepEqual(JSON.parse(String(scheduledPost.get("attached_media[0]"))), { media_fbid: "scheduled-photo-1" });
      assert.deepEqual(JSON.parse(String(scheduledPost.get("attached_media[1]"))), { media_fbid: "scheduled-photo-2" });
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("refuse de mélanger photos et vidéo dans une publication", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    try {
      const { publishMetaPageMedia } = await import("../lib/integrations");
      await assert.rejects(publishMetaPageMedia("Médias mélangés", [
        { name: "photo.jpg", type: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff]) },
        { name: "video.mp4", type: "video/mp4", bytes: new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]) },
      ]), /sans mélanger les formats/);
    } finally {
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("publie une photo avec sa légende via l’endpoint Page photos", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return Response.json({ id: "photo-123", post_id: "post-123" });
    }) as typeof fetch;
    try {
      const { publishMetaPageMedia } = await import("../lib/integrations");
      assert.deepEqual(await publishMetaPageMedia("Une photo", {
        name: "photo.jpg", type: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff]),
      }), { id: "post-123" });
      assert.equal(requestUrl, "https://graph.facebook.com/v27.0/123456/photos");
      const form = requestInit?.body as FormData;
      assert.equal(form.get("caption"), "Une photo");
      assert.equal(form.get("published"), "true");
      assert.equal((form.get("source") as File).name, "photo.jpg");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("publie une vidéo MP4 avec sa légende via l’API vidéo Meta", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return Response.json({ id: "video-123" });
    }) as typeof fetch;
    try {
      const { publishMetaPageMedia } = await import("../lib/integrations");
      assert.deepEqual(await publishMetaPageMedia("Une vidéo", {
        name: "video.mp4", type: "video/mp4", bytes: new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]),
      }), { id: "video-123" });
      assert.equal(requestUrl, "https://graph-video.facebook.com/v27.0/123456/videos");
      const form = requestInit?.body as FormData;
      assert.equal(form.get("description"), "Une vidéo");
      assert.equal(form.get("published"), "true");
      assert.equal((form.get("source") as File).name, "video.mp4");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("affiche une erreur de publication vidéo pertinente quand Meta refuse l’action", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async () => Response.json({ error: { code: 200 } }, { status: 400 })) as typeof fetch;
    try {
      const { publishMetaPageMedia } = await import("../lib/integrations");
      await assert.rejects(
        publishMetaPageMedia("Une vidéo", {
          name: "video.mp4", type: "video/mp4", bytes: new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]),
        }),
        (error: unknown) => error instanceof Error
          && /n’a pas pu publier cette publication/u.test(error.message)
          && !/modifier cette publication/u.test(error.message),
      );
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("programme une vidéo MP4 avec les paramètres de publication différée de Meta", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return Response.json({ id: "scheduled-video-123" });
    }) as typeof fetch;
    try {
      const scheduledAt = new Date(Date.now() + 10 * 60_000 + 5_000).toISOString();
      const { publishMetaPageMedia } = await import("../lib/integrations");
      assert.deepEqual(await publishMetaPageMedia("Vidéo programmée", {
        name: "video.mp4", type: "video/mp4", bytes: new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]),
      }, scheduledAt), {
        id: "scheduled-video-123",
        scheduled_publish_time: new Date(Math.floor(Date.parse(scheduledAt) / 1000) * 1000).toISOString(),
      });
      assert.equal(requestUrl, "https://graph-video.facebook.com/v27.0/123456/videos");
      const form = requestInit?.body as FormData;
      assert.equal(form.get("description"), "Vidéo programmée");
      assert.equal(form.get("published"), "false");
      assert.equal(form.get("scheduled_publish_time"), String(Math.floor(Date.parse(scheduledAt) / 1000)));
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });
});

describe("actualisation légère des commentaires Meta", () => {
  it("récupère les publications et commentaires récents sans lancer une requête par publication", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    const graphRequests: string[] = [];
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input) => {
      graphRequests.push(String(input));
      return Response.json({
        data: [{
          id: "123456_post",
          message: "Publication",
          created_time: "2026-11-15T05:00:00+0000",
          comments: {
            data: [{
              id: "123456_comment",
              message: "Nouveau commentaire",
              created_time: "2026-11-15T06:00:00+0000",
              from: { id: "789", name: "Client" },
              comments: { data: [] },
            }],
            paging: { cursors: { after: "comment-cursor" }, next: "https://graph.facebook.com/next" },
            summary: { total_count: 1 },
          },
          reactions: { summary: { total_count: 0 } },
          attachments: { data: [] },
          shares: { count: 0 },
        }],
        paging: { cursors: { after: "post-cursor" }, next: "https://graph.facebook.com/next-posts" },
      });
    }) as typeof fetch;
    try {
      const { listMetaPageComments } = await import("../lib/integrations");
      const result = await listMetaPageComments(undefined, true);
      assert.equal(graphRequests.length, 1);
      assert.match(graphRequests[0], /comments\.limit%2820%29/u);
      assert.equal(result.posts[0].comments[0].message, "Nouveau commentaire");
      assert.equal(result.posts[0].comments_count, 1);
      assert.equal(result.posts[0].comments_after, "comment-cursor");
      assert.equal(result.posts[0].comments_has_more, true);
      assert.equal(result.posts_after, "post-cursor");
      assert.equal(result.posts_has_more, true);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });
});

describe("publications programmées Meta", () => {
  it("liste toutes les publications de Page en attente sur plusieurs pages Meta", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    const scheduledAt = Math.floor((Date.now() + 60 * 60_000) / 1000);
    const requestUrls: string[] = [];
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input) => {
      const requestUrl = String(input);
      requestUrls.push(requestUrl);
      if (new URL(requestUrl).searchParams.has("after")) {
        return Response.json({
          data: [
            { id: "scheduled-3", message: "Troisième", is_published: false, scheduled_publish_time: scheduledAt + 300, full_picture: "https://cdn.example/third.jpg" },
          ],
        });
      }
      return Response.json({
        data: [
          { id: "scheduled-2", message: "Deuxième", is_published: false, scheduled_publish_time: scheduledAt + 600 },
          { id: "published", message: "Déjà publié", is_published: true, scheduled_publish_time: scheduledAt },
          { id: "without-time", message: "Sans programmation", is_published: false },
          { id: "scheduled-1", message: "Premier", is_published: false, scheduled_publish_time: String(scheduledAt) },
        ],
        paging: { cursors: { after: "cursor-2" } },
      });
    }) as typeof fetch;
    try {
      const { listMetaScheduledPagePosts } = await import("../lib/integrations");
      const result = await listMetaScheduledPagePosts();
      assert.match(requestUrls[0], /\/123456\/scheduled_posts\?/u);
      assert.equal(new URL(requestUrls[1]).searchParams.get("after"), "cursor-2");
      assert.deepEqual(result.posts.map((post) => post.id), ["scheduled-1", "scheduled-3", "scheduled-2"]);
      assert.equal(result.posts[0].scheduled_publish_time, new Date(scheduledAt * 1000).toISOString());
      assert.equal(result.posts[1].picture, "https://cdn.example/third.jpg");
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });
});

describe("programmation Meta", () => {
  it("programme une publication texte dans la fenêtre autorisée par Meta", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    let requestUrl = "";
    let requestBody: URLSearchParams | undefined;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input, init) => {
      requestUrl = String(input);
      requestBody = init?.body as URLSearchParams;
      return Response.json({ id: "scheduled-post-123" });
    }) as typeof fetch;
    try {
      const scheduledAt = new Date(Date.now() + 10 * 60_000 + 5_000).toISOString();
      const { publishMetaPagePost } = await import("../lib/integrations");
      const result = await publishMetaPagePost("Publication de test programmée", scheduledAt);
      assert.equal(requestUrl, "https://graph.facebook.com/v27.0/123456/feed");
      assert.equal(requestBody?.get("message"), "Publication de test programmée");
      assert.equal(requestBody?.get("published"), "false");
      assert.equal(Number(requestBody?.get("scheduled_publish_time")), Math.floor(Date.parse(scheduledAt) / 1000));
      assert.deepEqual(result, {
        id: "scheduled-post-123",
        scheduled_publish_time: new Date(Math.floor(Date.parse(scheduledAt) / 1000) * 1000).toISOString(),
      });
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("refuse une date hors de la fenêtre autorisée sans appeler Meta", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    let requestCount = 0;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async () => {
      requestCount += 1;
      return Response.json({ id: "should-not-exist" });
    }) as typeof fetch;
    try {
      const { publishMetaPagePost } = await import("../lib/integrations");
      await assert.rejects(
        publishMetaPagePost("Trop tôt", new Date(Date.now() + 9 * 60_000).toISOString()),
        /entre 10 minutes et 30 jours/u,
      );
      await assert.rejects(
        publishMetaPagePost("Trop loin", new Date(Date.now() + 31 * 24 * 60 * 60_000).toISOString()),
        /entre 10 minutes et 30 jours/u,
      );
      assert.equal(requestCount, 0);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });
});

describe("modification des photos d’un album Meta", () => {
  it("recrée l’album avec les photos conservées puis supprime l’ancien post", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    let uploadedPhotoCount = 0;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input, init) => {
      const requestUrl = String(input);
      requests.push({ url: requestUrl, init });
      if (requestUrl.includes("graph.facebook.com/v27.0/123456_789?fields=attachments")) {
        return Response.json({
          attachments: { data: [{ subattachments: { data: [
            { id: "111", media: { image: { src: "https://scontent.xx.fbcdn.net/one.jpg" } } },
            { id: "222", media: { image: { src: "https://scontent.xx.fbcdn.net/two.jpg" } } },
            { id: "333", media: { image: { src: "https://scontent.xx.fbcdn.net/three.jpg" } } },
          ] } }] },
        });
      }
      if (requestUrl.includes("fbcdn.net")) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { "Content-Type": "image/jpeg" } });
      }
      if (requestUrl.endsWith("/photos")) {
        uploadedPhotoCount += 1;
        return Response.json({ id: `replacement-photo-${uploadedPhotoCount}` });
      }
      if (requestUrl.endsWith("/feed")) return Response.json({ id: "replacement-post" });
      if (requestUrl.endsWith("/123456_789") && init?.method === "DELETE") return Response.json({ success: true });
      throw new Error(`Unexpected Meta request: ${requestUrl}`);
    }) as typeof fetch;
    try {
      const { replaceMetaPagePostPhotos } = await import("../lib/integrations");
      assert.deepEqual(await replaceMetaPagePostPhotos("123456_789", "Album réduit", ["222"]), {
        id: "replacement-post",
        replaced_id: "123456_789",
      });
      assert.equal(requests.length, 7);
      assert.equal(requests[1].url, "https://scontent.xx.fbcdn.net/one.jpg");
      assert.equal(requests[2].url, "https://scontent.xx.fbcdn.net/three.jpg");
      assert.equal(requests[5].url, "https://graph.facebook.com/v27.0/123456/feed");
      assert.equal(requests[6].url, "https://graph.facebook.com/v27.0/123456_789");
      const album = requests[5].init?.body as FormData;
      assert.equal(album.get("message"), "Album réduit");
      assert.deepEqual(JSON.parse(String(album.get("attached_media[0]"))), { media_fbid: "replacement-photo-1" });
      assert.deepEqual(JSON.parse(String(album.get("attached_media[1]"))), { media_fbid: "replacement-photo-2" });
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("refuse les identifiants de photos qui n’appartiennent pas à l’album", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    let requestCount = 0;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async () => {
      requestCount += 1;
      return Response.json({
        attachments: { data: [{ subattachments: { data: [
          { id: "111", media: { image: { src: "https://scontent.xx.fbcdn.net/one.jpg" } } },
          { id: "222", media: { image: { src: "https://scontent.xx.fbcdn.net/two.jpg" } } },
        ] } }] },
      });
    }) as typeof fetch;
    try {
      const { replaceMetaPagePostPhotos } = await import("../lib/integrations");
      await assert.rejects(replaceMetaPagePostPhotos("123456_789", "Album", ["999"]), /ne fait plus partie de cet album/);
      assert.equal(requestCount, 1);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });
});

describe("lecture des vidéos Meta", () => {
  it("retrouve l’identifiant d’une ancienne vidéo dans les détails de sa publication", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    const requests: string[] = [];
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.includes("/posts?")) {
        return Response.json({ data: [{
          id: "123456_post",
          message: "Vidéo ancienne",
          created_time: "2026-08-16T10:00:00+0000",
          attachments: { data: [{ media_type: "video", type: "video_inline" }] },
          comments: { data: [], summary: { total_count: 0 } },
          reactions: { summary: { total_count: 0 } },
          shares: { count: 0 },
        }] });
      }
      return Response.json({ attachments: { data: [{ media_type: "video", target: { id: "987654" } }] } });
    }) as typeof fetch;
    try {
      const { listMetaPageComments } = await import("../lib/integrations");
      const result = await listMetaPageComments(undefined, true);
      assert.equal(result.posts[0].video_id, "987654");
      assert.equal(result.posts[0].video_error, "");
      assert.equal(requests.length, 2);
      assert.ok(requests[1].includes("attachments"));
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("transmet la plage demandée au flux Meta sans exposer la source CDN", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input, init) => {
      const requestUrl = String(input);
      requests.push({ url: requestUrl, init });
      if (requestUrl.includes("graph.facebook.com")) {
        return Response.json({ source: "https://video.xx.fbcdn.net/sample.mp4" });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Range": "bytes 0-2/100",
          "Content-Length": "3",
          "Accept-Ranges": "bytes",
        },
      });
    }) as typeof fetch;
    try {
      const { getMetaPostVideo } = await import("../lib/integrations");
      const result = await getMetaPostVideo("987654", "bytes=0-2");
      assert.equal(result.status, 206);
      assert.equal(result.mime, "video/mp4");
      assert.equal(result.contentRange, "bytes 0-2/100");
      assert.equal(requests.length, 2);
      assert.match(requests[0].url, /987654\?fields=source$/);
      assert.equal(requests[1].url, "https://video.xx.fbcdn.net/sample.mp4");
      assert.equal(new Headers(requests[1].init?.headers).get("range"), "bytes=0-2");
      assert.equal(new Headers(requests[0].init?.headers).get("authorization"), "Bearer test-page-token");
      assert.equal(new Headers(requests[1].init?.headers).has("authorization"), false);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });

  it("refuse les URL vidéo hors des domaines CDN Meta autorisés", async () => {
    const originalPageId = process.env.META_PAGE_ID;
    const originalPageToken = process.env.META_PAGE_ACCESS_TOKEN;
    const originalFetchForTest = globalThis.fetch;
    let requestCount = 0;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async () => {
      requestCount += 1;
      return Response.json({ source: "https://example.com/unsafe.mp4" });
    }) as typeof fetch;
    try {
      const { getMetaPostVideo } = await import("../lib/integrations");
      await assert.rejects(getMetaPostVideo("987654"), /Meta ne fournit pas de flux vidéo accessible/);
      assert.equal(requestCount, 1);
    } finally {
      globalThis.fetch = originalFetchForTest;
      if (originalPageId === undefined) delete process.env.META_PAGE_ID;
      else process.env.META_PAGE_ID = originalPageId;
      if (originalPageToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
      else process.env.META_PAGE_ACCESS_TOKEN = originalPageToken;
    }
  });
});

function cookieHeader(response: Response): string {
  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie);
  return setCookie
    .split(/,\s*(?=[^;,]+=)/)
    .map((cookie) => cookie.split(";", 1)[0])
    .join("; ");
}

before(async () => {
  supabaseDatabaseUrl = process.env.CABALOU_SUPABASE_DATABASE_URL;
  delete process.env.CABALOU_SUPABASE_DATABASE_URL;
  for (const key of ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) {
    originalAuthEnv[key] = process.env[key];
  }
  process.env.SUPABASE_URL = "https://test.supabase.co";
  process.env.SUPABASE_ANON_KEY = "test-anon-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body
      ? JSON.parse(String(init.body)) as Record<string, unknown>
      : {};
    if (url.pathname === "/auth/v1/admin/users" && init?.method === "POST") {
      const email = String(body.email).toLowerCase();
      if (authUsers.has(email)) return Response.json({ msg: "already registered" }, { status: 422 });
      const id = `test-auth-${++authUserSequence}`;
      authUsers.set(email, { id, email, password: String(body.password) });
      return Response.json({ id, email });
    }
    if (url.pathname.startsWith("/auth/v1/admin/users/") && init?.method === "DELETE") {
      const id = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      for (const [email, user] of authUsers) if (user.id === id) authUsers.delete(email);
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "password") {
      const user = authUsers.get(String(body.email).toLowerCase());
      if (!user || user.password !== body.password) return Response.json({}, { status: 400 });
      return Response.json({
        access_token: `access-${user.id}`, refresh_token: `refresh-${user.id}`,
        expires_in: 3600, user: { id: user.id, email: user.email },
      });
    }
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token") {
      const id = String(body.refresh_token).replace(/^refresh-/, "");
      const user = [...authUsers.values()].find((item) => item.id === id);
      if (!user) return Response.json({}, { status: 400 });
      return Response.json({
        access_token: `access-${user.id}`, refresh_token: `refresh-${user.id}`,
        expires_in: 3600, user: { id: user.id, email: user.email },
      });
    }
    if (url.pathname === "/auth/v1/user") {
      const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
      const id = token?.replace(/^access-/, "");
      const user = [...authUsers.values()].find((item) => item.id === id);
      return user
        ? Response.json({ id: user.id, email: user.email })
        : Response.json({}, { status: 401 });
    }
    return Response.json({ message: "Unhandled test auth request" }, { status: 500 });
  }) as typeof fetch;
  directory = await mkdtemp(join(tmpdir(), "cabalou-next-"));
  databasePath = join(directory, "test.sqlite3");
  process.env.CABALOU_DB_PATH = databasePath;
  process.env.CABALOU_SESSION_SECRET = "test-session-secret-0123456789-abcdefgh";
  database = await import("../lib/db");
  service = await import("../lib/service");
  security = await import("../lib/security");
  workflows = await import("../lib/workflows");
  route = await import("../app/api/[...path]/route");
  await service.ensureDatabaseInitialized();
  adminId = await service.createUser(null, {
    username: "admin", email: "admin@example.test", display_name: "Administrateur",
    password: "Password admin local 123!", role: "admin",
  });
  managerId = await service.createUser(adminId, {
    username: "manager", email: "manager@example.test", display_name: "Responsable",
    password: "Password manager 123!", role: "marketing_manager",
  });
  viewerId = await service.createUser(adminId, {
    username: "viewer", email: "viewer@example.test", display_name: "Lecture seule",
    password: "Password viewer 123!", role: "viewer",
  });
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  delete process.env.CABALOU_DB_PATH;
  delete process.env.CABALOU_SESSION_SECRET;
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalAuthEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (supabaseDatabaseUrl === undefined) delete process.env.CABALOU_SUPABASE_DATABASE_URL;
  else process.env.CABALOU_SUPABASE_DATABASE_URL = supabaseDatabaseUrl;
});

describe("migration Next Cabalou", () => {
  it("convertit les identifiants PostgreSQL en nombres sûrs", () => {
    assert.equal(database.parsePostgresBigint("42"), 42);
    assert.throws(() => database.parsePostgresBigint("9007199254740992"), /dépasse la plage/);
  });

  it("authentifie le nom d’utilisateur Cabalou par Supabase Auth", async () => {
    assert.equal((await security.authenticate("admin", "Password admin local 123!"))?.user.id, adminId);
    assert.equal(await security.authenticate("admin", "incorrect"), null);
  });

  it("masque les détails techniques des intégrations aux utilisateurs non administrateurs", async () => {
    const viewerLogin = await route.POST(new NextRequest("http://127.0.0.1:3000/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
      body: JSON.stringify({ username: "viewer", password: "Password viewer 123!" }),
    }));
    const viewerResponse = await route.GET(new NextRequest("http://127.0.0.1:3000/api/integrations", {
      headers: { cookie: cookieHeader(viewerLogin) },
    }));
    assert.equal(viewerResponse.status, 200);
    const viewerIntegrations = (await viewerResponse.json() as { integrations: Record<string, unknown>[] }).integrations;
    const viewerMeta = viewerIntegrations.find((item) => item.id === "meta_page");
    assert.ok(viewerMeta);
    assert.equal("required_environment" in viewerMeta, false);
    assert.equal("missing_environment" in viewerMeta, false);
    assert.equal("setup_url" in viewerMeta, false);
    assert.equal("scopes" in viewerMeta, false);
    assert.equal("purpose" in viewerMeta, false);
    assert.equal(JSON.stringify(viewerIntegrations).includes("META_PAGE_ACCESS_TOKEN"), false);
    const viewerCheck = viewerMeta.last_check as Record<string, unknown> | null;
    assert.equal(viewerCheck?.message, undefined);

    const adminLogin = await route.POST(new NextRequest("http://127.0.0.1:3000/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
      body: JSON.stringify({ username: "admin", password: "Password admin local 123!" }),
    }));
    const adminResponse = await route.GET(new NextRequest("http://127.0.0.1:3000/api/integrations", {
      headers: { cookie: cookieHeader(adminLogin) },
    }));
    const adminIntegrations = (await adminResponse.json() as { integrations: Record<string, unknown>[] }).integrations;
    const adminMeta = adminIntegrations.find((item) => item.id === "meta_page");
    assert.ok(adminMeta);
    assert.ok(Array.isArray(adminMeta.required_environment));
    assert.equal(typeof adminMeta.scopes, "string");
  });

  it("crée les comptes dans Supabase Auth et conserve le nom d’utilisateur", async () => {
    const operatorId = await service.createUser(adminId, {
      username: "short-password", email: "operator@example.test",
      display_name: "Opérateur", password: "Admin123!", role: "operator",
    });
    assert.equal((await security.authenticate("short-password", "Admin123!"))?.user.id, operatorId);
    await assert.rejects(service.createUser(adminId, {
      username: "invalid-email", email: "invalid", display_name: "E-mail invalide",
      password: "Admin123!", role: "operator",
    }), /e-mail est invalide/);
  });

  it("supprime un utilisateur administrateurement et protège le compte courant", async () => {
    await assert.rejects(service.deleteUser(adminId, adminId), /supprimer votre propre compte/);
    await assert.rejects(service.deleteUser(managerId, adminId), /dernier administrateur actif/);
    const operatorId = await service.createUser(adminId, {
      username: "delete-me", email: "delete-me@example.test",
      display_name: "Compte à supprimer", password: "DeleteMe123!", role: "operator",
    });
    assert.deepEqual(await service.deleteUser(adminId, operatorId), { id: operatorId });
    assert.equal((await service.listUsers()).some((item) => item.id === operatorId), false);
  });

  it("applique les transitions de validation et limite l’auto-approbation aux responsables marketing", async () => {
    const post = await service.savePost(adminId, null, {
      title: "Test Cabalou", channel: "facebook", body: "Brouillon", destination_url: "https://cabalou.net/",
      scheduled_date: "2026-12-01", scheduled_time: "10:30",
    }) as { id: number };
    await service.savePostImage(adminId, post.id, Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]), "image/jpeg");
    await service.submitPost(adminId, post.id);
    assert.equal((await service.reviewPost(adminId, "admin", post.id, true) as { status: string }).status, "approved");
  });

  it("autorise un responsable marketing à approuver un contenu qu’il n’a pas créé", async () => {
    const post = await service.savePost(adminId, null, {
      title: "Test responsable", channel: "facebook", body: "Brouillon", destination_url: "https://cabalou.net/",
      scheduled_date: "2026-12-02", scheduled_time: "11:00",
    }) as { id: number };
    await service.savePostImage(adminId, post.id, Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]), "image/jpeg");
    await service.submitPost(adminId, post.id);
    assert.equal((await service.reviewPost(managerId, "marketing_manager", post.id, true) as { status: string }).status, "approved");
    assert.equal((await service.recordManualPublication(managerId, post.id, "https://facebook.com/cabalou/post") as { status: string }).status, "published_manual");
  });

  it("supprime les brouillons et permet de supprimer ou remettre en brouillon un contenu soumis", async () => {
    const draft = await service.savePost(adminId, null, {
      title: "Brouillon à supprimer", channel: "facebook", body: "Texte de test",
      destination_url: "https://cabalou.net/",
    }) as { id: number };
    assert.deepEqual(await service.deletePost(adminId, draft.id), { id: draft.id });
    assert.equal(await service.getPost(draft.id), null);

    const pending = await service.savePost(adminId, null, {
      title: "Contenu en validation", channel: "facebook", body: "Texte de test",
      destination_url: "https://cabalou.net/", scheduled_date: "2026-12-03", scheduled_time: "12:00",
    }) as { id: number };
    await service.savePostImage(adminId, pending.id, Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]), "image/jpeg");
    await service.submitPost(adminId, pending.id);
    assert.equal((await service.returnPostToDraft(adminId, pending.id) as { status: string }).status, "draft");
    await service.submitPost(adminId, pending.id);
    assert.deepEqual(await service.deletePost(adminId, pending.id), { id: pending.id });
    assert.equal(await service.getPost(pending.id), null);
  });

  it("permet de remettre en brouillon ou supprimer un contenu approuvé", async () => {
    const approved = await service.savePost(adminId, null, {
      title: "Contenu approuvé modifiable", channel: "facebook", body: "Texte approuvé",
      destination_url: "https://cabalou.net/", scheduled_date: "2026-12-04", scheduled_time: "12:30",
    }) as { id: number };
    await service.savePostImage(adminId, approved.id, Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]), "image/jpeg");
    await service.submitPost(adminId, approved.id);
    await service.reviewPost(adminId, "admin", approved.id, true);

    assert.equal((await service.returnPostToDraft(adminId, approved.id) as { status: string }).status, "draft");
    await service.submitPost(adminId, approved.id);
    await service.reviewPost(adminId, "admin", approved.id, true);
    assert.deepEqual(await service.deletePost(adminId, approved.id), { id: approved.id });
    assert.equal(await service.getPost(approved.id), null);
  });

  it("bloque les parcours de réactivation sans base valide et après opposition", async () => {
    const contact = await workflows.createReactivation(adminId, {
      external_ref: "client-ref-001", last_booking_date: "2025-01-10", contact_basis: "pending",
    }) as { id: number };
    await assert.rejects(workflows.act(adminId, "reactivation", contact.id, "contacted", {}), /Aucun suivi n’est autorisé/);
    await workflows.act(adminId, "reactivation", contact.id, "set-basis", { contact_basis: "consent" });
    await workflows.act(adminId, "reactivation", contact.id, "contacted", { note: "Contact manuel" });
    await workflows.act(adminId, "reactivation", contact.id, "opt-out", { note: "Opposition reçue" });
    await assert.rejects(workflows.act(adminId, "reactivation", contact.id, "contacted", {}), /Aucun suivi n’est autorisé/);
  });

  it("exige un consentement pour le retargeting et valide strictement les dates", async () => {
    const prospect = await workflows.createRetargeting(adminId, {
      external_ref: "prospect-ref-01", interest_label: "Séjour urbain", source: "Formulaire",
      consent_confirmed: false,
    }) as { id: number };
    await assert.rejects(workflows.act(adminId, "retargeting", prospect.id, "contacted", {}), /Aucun suivi n’est autorisé/);
    await workflows.act(adminId, "retargeting", prospect.id, "set-basis", { source: "Consentement enregistré" });
    await workflows.act(adminId, "retargeting", prospect.id, "contacted", { note: "Contact autorisé" });
    await assert.rejects(workflows.createGroup(adminId, {
      source_group: "Groupe local", city: "Libreville", request_summary: "Recherche de logement",
      desired_date: "2025-02-31",
    }), /date souhaitée/);
  });

  it("sauvegarde uniquement des rapports et mesures SEO sourcés", async () => {
    const report = await service.saveMonthlyReport(adminId, {
      period: "2025-02", metrics: { groups_contacts: 4, google_average_position: 3.5 },
      source_note: "Statistiques mensuelles réelles",
    }) as { metrics: Record<string, number> };
    assert.equal(report.metrics.groups_contacts, 4);
    await assert.rejects(service.saveMonthlyReport(adminId, {
      period: "2025-02", metrics: { groups_contacts: 1.5 }, source_note: "Source",
    }), /entiers/);

    const metric = await service.saveSeoMetric(adminId, {
      metric_date: "2025-02-01", query_text: "location logement", page_path: "/logements",
      clicks: 10, impressions: 100, average_position: 4.2,
    }) as { source: string; ctr: number };
    assert.equal(metric.source, "manual");
    assert.equal(metric.ctr, 0.1);
    await assert.rejects(service.saveSeoMetric(adminId, {
      metric_date: "2025-02-01", query_text: "autre", page_path: "/",
      clicks: 11, impressions: 10, average_position: 4,
    }), /clics ne peuvent pas dépasser/);
  });

  it("récupère les vues et abonnés Meta avec les métriques Page actuelles", async () => {
    const envKeys = ["META_PAGE_ID", "META_PAGE_ACCESS_TOKEN"];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    const previousFetch = globalThis.fetch;
    let requestUrl = "";
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async (input) => {
      requestUrl = String(input);
      return Response.json({ data: [
        { name: "page_media_view", values: [{ value: 3 }, { value: 5 }] },
        { name: "page_follows", values: [{ value: 84 }, { value: 86 }] },
      ] });
    }) as typeof fetch;
    try {
      const report = await service.monthlyReport("2025-02") as {
        metrics: Record<string, number>;
        automatic_metrics: string[];
      };
      const query = new URL(requestUrl).searchParams;
      assert.equal(query.get("metric"), "page_media_view,page_follows");
      assert.equal(report.metrics.social_views, 8);
      assert.equal(report.metrics.social_followers, 86);
      assert.ok(report.automatic_metrics.includes("social_publications"));
      assert.ok(report.automatic_metrics.includes("social_views"));
      assert.ok(report.automatic_metrics.includes("social_followers"));
    } finally {
      globalThis.fetch = previousFetch;
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("laisse les statistiques Meta modifiables quand la Page refuse les métriques", async () => {
    const envKeys = ["META_PAGE_ID", "META_PAGE_ACCESS_TOKEN"];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    const previousFetch = globalThis.fetch;
    process.env.META_PAGE_ID = "123456";
    process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
    globalThis.fetch = (async () => Response.json({ error: { code: 200 } }, { status: 403 })) as typeof fetch;
    try {
      const report = await service.monthlyReport("2025-03") as {
        metrics: Record<string, number | undefined>;
        automatic_metrics: string[];
        social_metrics_error: string | null;
      };
      assert.equal(report.metrics.social_views, undefined);
      assert.equal(report.metrics.social_followers, undefined);
      assert.ok(!report.automatic_metrics.includes("social_views"));
      assert.ok(!report.automatic_metrics.includes("social_followers"));
      assert.match(report.social_metrics_error ?? "", /read_insights/u);
    } finally {
      globalThis.fetch = previousFetch;
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("remplace les données Search Console d’une période sans écraser les saisies manuelles", async () => {
    const startDate = "2025-04-01";
    const endDate = "2025-04-02";
    const detail = {
      metric_date: startDate, query_text: "hotel cabalou", page_url: "https://cabalou.net/",
      country: "gab", device: "MOBILE", clicks: 4, impressions: 40, ctr: 0.1, average_position: 5.5,
    };
    const daily = {
      metric_date: startDate, query_text: "", page_url: "", country: "", device: "",
      clicks: 8, impressions: 80, ctr: 0.1, average_position: 6,
    };
    await service.saveSeoMetric(adminId, {
      metric_date: startDate, query_text: "hotel cabalou", page_path: "/",
      clicks: 1, impressions: 5, average_position: 3,
    });
    await service.replaceSearchConsoleMetrics(adminId, startDate, endDate, [detail], [daily]);
    let report = await service.seoMetrics(startDate, endDate) as {
      metrics: Record<string, unknown>[];
      search_console_metrics: Record<string, unknown>[];
      summary: Record<string, unknown>;
      latest_sync: Record<string, unknown> | null;
    };
    assert.equal(report.metrics[0]?.source, "manual");
    assert.equal(report.search_console_metrics[0]?.query_text, "hotel cabalou");
    assert.equal(report.search_console_metrics[0]?.country, "gab");
    assert.equal(report.search_console_metrics[0]?.device, "MOBILE");
    assert.equal(report.summary.clicks, 8);
    assert.equal(report.summary.impressions, 80);
    assert.equal(typeof report.summary.ctr, "number");
    assert.equal(report.summary.ctr, 0.1);
    assert.equal(report.summary.average_position, 6);
    assert.equal(report.latest_sync?.rows_synced, 1);

    await service.replaceSearchConsoleMetrics(adminId, startDate, endDate, [], []);
    report = await service.seoMetrics(startDate, endDate) as typeof report;
    assert.equal(report.search_console_metrics.length, 0);
    assert.equal(report.summary.clicks, 0);
    assert.equal(report.metrics[0]?.source, "manual");
  });

  it("récupère les résultats Search Analytics avec le jeton OAuth en lecture seule", async () => {
    const envKeys = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN", "GOOGLE_SEARCH_CONSOLE_SITE_URL"];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    const previousFetch = globalThis.fetch;
    const requests: Record<string, unknown>[] = [];
    for (const [key, value] of Object.entries({
      GOOGLE_CLIENT_ID: "test-google-client",
      GOOGLE_CLIENT_SECRET: "test-google-secret",
      GOOGLE_REFRESH_TOKEN: "test-google-refresh",
      GOOGLE_SEARCH_CONSOLE_SITE_URL: "sc-domain:cabalou.net",
    })) process.env[key] = value;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get("client_id"), "test-google-client");
        assert.equal(form.get("client_secret"), "test-google-secret");
        assert.equal(form.get("refresh_token"), "test-google-refresh");
        return Response.json({ access_token: "test-google-access" });
      }
      assert.ok(url.includes("/sites/sc-domain%3Acabalou.net/searchAnalytics/query"));
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-google-access");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      if (Array.isArray(body.dimensions) && body.dimensions.length === 1) {
        return Response.json({ rows: [{
          keys: ["2025-04-01"], clicks: 8, impressions: 80, ctr: 0.1, position: 6,
        }] });
      }
      return Response.json({ rows: [{
        keys: ["2025-04-01", "hotel cabalou", "https://cabalou.net/", "gab", "MOBILE"],
        clicks: 4, impressions: 40, ctr: 0.1, position: 5.5,
      }] });
    }) as typeof fetch;
    try {
      const integrations = await import("../lib/integrations");
      const results = await integrations.fetchGoogleSearchConsoleMetrics("2025-04-01", "2025-04-02");
      assert.equal(results.metrics.length, 1);
      assert.deepEqual(results.metrics[0], {
        metric_date: "2025-04-01", query_text: "hotel cabalou", page_url: "https://cabalou.net/",
        country: "gab", device: "MOBILE", clicks: 4, impressions: 40, ctr: 0.1, average_position: 5.5,
      });

      assert.equal(results.dailyMetrics[0]?.query_text, "");
      assert.equal(results.dailyMetrics[0]?.clicks, 8);
      assert.equal(requests.length, 2);
      assert.ok(requests.some((body) => JSON.stringify(body.dimensions) === JSON.stringify(["date", "query", "page", "country", "device"])));
      assert.ok(requests.every((body) => body.searchType === "web"));
      assert.throws(
        () => integrations.validateGoogleSearchConsoleDateRange("2025-01-01", "2025-04-01"),
        /90 jours maximum/u,
      );
    } finally {
      globalThis.fetch = previousFetch;
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("vérifie l’accès réel à Search Analytics lors du test d’intégration Google", async () => {
    const envKeys = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN", "GOOGLE_SEARCH_CONSOLE_SITE_URL"];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    const previousFetch = globalThis.fetch;
    const requests: string[] = [];
    Object.assign(process.env, {
      GOOGLE_CLIENT_ID: "test-google-client",
      GOOGLE_CLIENT_SECRET: "test-google-secret",
      GOOGLE_REFRESH_TOKEN: "test-google-refresh",
      GOOGLE_SEARCH_CONSOLE_SITE_URL: "sc-domain:cabalou.net",
    });
    globalThis.fetch = (async (input) => {
      const url = String(input);
      requests.push(url);
      if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "test-google-access" });
      if (url === "https://www.googleapis.com/webmasters/v3/sites") {
        return Response.json({ siteEntry: [{ siteUrl: "sc-domain:cabalou.net" }] });
      }
      return Response.json({ rows: [] });
    }) as typeof fetch;
    try {
      const { testIntegration } = await import("../lib/integrations");
      const result = await testIntegration("google_search_console");
      assert.match(result.message, /Search Analytics accessibles/u);
      assert.ok(requests.some((url) => url.endsWith("/sites")));
      assert.ok(requests.some((url) => url.includes("/searchAnalytics/query")));
    } finally {
      globalThis.fetch = previousFetch;
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("explique un refus de droits de Search Console pendant la synchronisation", async () => {
    const envKeys = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN", "GOOGLE_SEARCH_CONSOLE_SITE_URL"];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    const previousFetch = globalThis.fetch;
    for (const [key, value] of Object.entries({
      GOOGLE_CLIENT_ID: "test-google-client",
      GOOGLE_CLIENT_SECRET: "test-google-secret",
      GOOGLE_REFRESH_TOKEN: "test-google-refresh",
      GOOGLE_SEARCH_CONSOLE_SITE_URL: "sc-domain:cabalou.net",
    })) process.env[key] = value;
    globalThis.fetch = (async (input) => String(input) === "https://oauth2.googleapis.com/token"
      ? Response.json({ access_token: "test-google-access" })
      : Response.json({ error: { status: "PERMISSION_DENIED" } }, { status: 403 })) as typeof fetch;
    try {
      const integrations = await import("../lib/integrations");
      await assert.rejects(
        integrations.fetchGoogleSearchConsoleMetrics("2025-04-01", "2025-04-02"),
        /Vérifiez que l’API est activée.*webmasters\.readonly/u,
      );
    } finally {
      globalThis.fetch = previousFetch;
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("synchronise Search Console par une route protégée aux responsables", async () => {
    const adminLogin = await route.POST(new NextRequest("http://127.0.0.1:3000/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
      body: JSON.stringify({ username: "admin", password: "Password admin local 123!" }),
    }));
    const adminCsrf = (await adminLogin.json() as { csrf: string }).csrf;
    const adminCookie = cookieHeader(adminLogin);
    const viewerLogin = await route.POST(new NextRequest("http://127.0.0.1:3000/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
      body: JSON.stringify({ username: "viewer", password: "Password viewer 123!" }),
    }));
    const viewerCsrf = (await viewerLogin.json() as { csrf: string }).csrf;
    const viewerCookie = cookieHeader(viewerLogin);
    const envKeys = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN", "GOOGLE_SEARCH_CONSOLE_SITE_URL"];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    const previousFetch = globalThis.fetch;
    const googleCalls: string[] = [];
    for (const [key, value] of Object.entries({
      GOOGLE_CLIENT_ID: "test-google-client",
      GOOGLE_CLIENT_SECRET: "test-google-secret",
      GOOGLE_REFRESH_TOKEN: "test-google-refresh",
      GOOGLE_SEARCH_CONSOLE_SITE_URL: "sc-domain:cabalou.net",
    })) process.env[key] = value;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "test.supabase.co") return previousFetch(input, init);
      googleCalls.push(url.href);
      if (url.href === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "test-google-access" });
      }
      const query = JSON.parse(String(init?.body)) as { dimensions: string[] };
      return Response.json({ rows: [{
        keys: query.dimensions.length === 1
          ? ["2025-04-03"]
          : ["2025-04-03", "hotel cabalou", "https://cabalou.net/", "gab", "MOBILE"],
        clicks: 4, impressions: 40, ctr: 0.1, position: 5.5,
      }] });
    }) as typeof fetch;
    try {
      const response = await route.POST(new NextRequest("http://127.0.0.1:3000/api/seo/sync", {
        method: "POST",
        headers: {
          "content-type": "application/json", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000",
          cookie: adminCookie, "x-csrf-token": adminCsrf,
        },
        body: JSON.stringify({ start_date: "2025-04-03", end_date: "2025-04-03" }),
      }));
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { rows_synced: number }).rows_synced, 1);
      assert.equal(googleCalls.length, 3);

      const forbidden = await route.POST(new NextRequest("http://127.0.0.1:3000/api/seo/sync", {
        method: "POST",
        headers: {
          "content-type": "application/json", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000",
          cookie: viewerCookie, "x-csrf-token": viewerCsrf,
        },
        body: JSON.stringify({ start_date: "2025-04-03", end_date: "2025-04-03" }),
      }));
      assert.equal(forbidden.status, 403);
      assert.equal(googleCalls.length, 3);
    } finally {
      globalThis.fetch = previousFetch;
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("réinitialise l’approbation lors du remplacement ou retrait d’une photo", async () => {
    const post = await service.savePost(adminId, null, {
      title: "Photo test", channel: "facebook", body: "Brouillon", destination_url: "https://cabalou.net/",
      scheduled_date: "2026-12-04", scheduled_time: "13:00",
    }) as { id: number };
    await service.savePostImage(adminId, post.id, Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]), "image/jpeg");
    await service.submitPost(adminId, post.id);
    await service.savePostImage(adminId, post.id, Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]), "image/jpeg");
    assert.equal((await service.getPost(post.id) as { status: string }).status, "draft");
    assert.equal((await service.getPostImage(post.id))?.mime, "image/jpeg");
    await service.deletePostImage(adminId, post.id);
    assert.equal(await service.getPostImage(post.id), null);
  });

  it("masque les coordonnées B2B aux comptes en lecture seule", async () => {
    await workflows.createB2B(adminId, {
      company: "Hôtel Démo", contact_name: "Contact Démo", email: "contact@example.test",
      source: "Demande reçue", legal_basis: "pending",
    });
    const result = (await workflows.listWorkflows(false)).b2b as Record<string, unknown>[];
    assert.equal(result[0].contact_name, "");
    assert.equal(result[0].email, "");
    assert.equal(viewerId > 0, true);
  });

  it("sert la session, refuse l’origine étrangère et protège les mutations par CSRF", async () => {
    const anonymous = await route.GET(new NextRequest("http://127.0.0.1:3000/api/session"));
    assert.deepEqual(await anonymous.json(), { authenticated: false });

    const login = await route.POST(new NextRequest("http://127.0.0.1:3000/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
      body: JSON.stringify({ username: "admin", password: "Password admin local 123!" }),
    }));
    assert.equal(login.status, 200);
    const authenticated = await login.json() as { csrf: string };
    const cookie = cookieHeader(login);
    assert.match(cookie, /cabalou_session=/);
    assert.match(cookie, /cabalou_access_token=/);
    assert.match(cookie, /cabalou_refresh_token=/);

    const refreshed = await route.GET(new NextRequest("http://127.0.0.1:3000/api/session", {
      headers: { cookie: cookie.replace(/cabalou_access_token=[^;]+/, "cabalou_access_token=expired") },
    }));
    assert.equal(refreshed.status, 200);
    assert.equal((await refreshed.json() as { authenticated: boolean }).authenticated, true);
    assert.match(cookieHeader(refreshed), /cabalou_access_token=access-test-auth-1/);
    assert.match(cookieHeader(refreshed), /cabalou_refresh_token=refresh-test-auth-1/);

    const deniedOrigin = await route.POST(new NextRequest("http://127.0.0.1:3000/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", cookie, "x-csrf-token": authenticated.csrf, origin: "https://attacker.example" },
      body: JSON.stringify({ title: "Test", channel: "facebook", body: "", destination_url: "https://cabalou.net/" }),
    }));
    assert.equal(deniedOrigin.status, 403);

    const deniedCsrf = await route.POST(new NextRequest("http://127.0.0.1:3000/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", cookie, origin: "http://127.0.0.1:3000" },
      body: JSON.stringify({ title: "Test", channel: "facebook", body: "", destination_url: "https://cabalou.net/" }),
    }));
    assert.equal(deniedCsrf.status, 403);

    const created = await route.POST(new NextRequest("http://127.0.0.1:3000/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", cookie, "x-csrf-token": authenticated.csrf, origin: "http://127.0.0.1:3000" },
      body: JSON.stringify({ title: "API test", channel: "facebook", body: "", destination_url: "https://cabalou.net/" }),
    }));
    assert.equal(created.status, 200);
    assert.ok((await created.json() as { post: unknown }).post);

    const duplicateUser = await route.POST(new NextRequest("http://127.0.0.1:3000/api/users", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", cookie, "x-csrf-token": authenticated.csrf, origin: "http://127.0.0.1:3000" },
      body: JSON.stringify({ username: "manager", email: "manager@example.test", display_name: "Doublon", password: "Password duplicate 123!", role: "operator" }),
    }));
    assert.equal(duplicateUser.status, 409);

    const viewerLogin = await route.POST(new NextRequest("http://127.0.0.1:3000/api/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "viewer", password: "Password viewer 123!" }),
    }));
    assert.equal(viewerLogin.status, 200);
    const viewerSession = await viewerLogin.json() as { csrf: string };
    const viewerCookie = cookieHeader(viewerLogin);
    const forbidden = await route.POST(new NextRequest("http://127.0.0.1:3000/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: viewerCookie, "x-csrf-token": viewerSession.csrf },
      body: JSON.stringify({ title: "Viewer test", channel: "facebook", body: "", destination_url: "https://cabalou.net/" }),
    }));
    assert.equal(forbidden.status, 403);
  });
});
