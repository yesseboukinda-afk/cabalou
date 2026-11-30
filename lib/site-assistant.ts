import { HttpError } from "./security";
import { aiProviderCascade, aiProviderError, type AiProviderConfig } from "./ai-provider";
import { dashboard } from "./service";
import { formatPercent } from "./format";
const CHAT_VIEWS = ["dashboard", "content", "calendar", "comments", "workflows", "seo", "reports", "users", "audit", "integrations"] as const;
type ChatView = typeof CHAT_VIEWS[number];
type ChatRole = "user" | "assistant";
type AssistantOperation = {
  method: "POST" | "PATCH" | "DELETE";
  path: string;
  summary: string;
  payload: Record<string, unknown>;
};

type AssistantAction = {
  type: "none" | "navigate" | "open_content_create" | "prepare_content" | "prepare_meta_post" | "execute";
  view: ChatView | null;
  content: {
    title: string;
    objective: string;
    tone: string;
    audience: string;
    brief: string;
    channel: "facebook";
  } | null;
  meta_post: { message: string } | null;
  operation: AssistantOperation | null;
};

function isChatView(value: unknown): value is ChatView {
  return typeof value === "string" && CHAT_VIEWS.includes(value as ChatView);
}

function containsPersonalContact(text: string): boolean {
  const hasEmail = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/u.test(text);
  const withoutDates = text.replace(/\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})\b/gu, "");
  const hasPhone = [...withoutDates.matchAll(/(?<!\w)\+?\d[\d\s().-]{6,}\d(?!\w)/gu)]
    .some((match) => (match[0].match(/\d/gu) ?? []).length >= 8);
  const hasApiSecret = /\b(?:sk-[A-Za-z0-9_-]{20,}|Bearer\s+\S{20,})\b/iu.test(text);
  return hasEmail || hasPhone || hasApiSecret;
}

function roleCanEdit(role: string) {
  return ["admin", "marketing_manager", "operator"].includes(role);
}

function isAllowedAssistantOperation(method: string, path: string, role: string) {
  const canEdit = roleCanEdit(role);
  const canReview = role === "admin" || role === "marketing_manager";
  if (method === "POST") {
    if (path === "/api/users") return role === "admin";
    if (path === "/api/posts" || path === "/api/reports" || path === "/api/seo/manual"
      || path === "/api/meta/posts") return canEdit;
    if (/^\/api\/meta\/posts\/[\w.-]+\/replace-media$/u.test(path)) return canReview;
    if (/^\/api\/meta\/posts\/[\w.-]+\/comments$/u.test(path)
      || /^\/api\/meta\/comments\/[\w.-]+\/reply$/u.test(path)
      || /^\/api\/posts\/\d+\/submit$/u.test(path)
      || /^\/api\/posts\/\d+\/published-manual$/u.test(path)
      || /^\/api\/workflows\/(?:social|groups|b2b|reactivation|retargeting)$/u.test(path)
      || path === "/api/workflows/seo-targets"
      || /^\/api\/workflows\/(?:social|groups|b2b|reactivation|retargeting)\/\d+\/[a-z-]+$/u.test(path)
      || /^\/api\/workflows\/seo-targets\/\d+$/u.test(path)) return canEdit;
    if (/^\/api\/posts\/\d+\/(?:approve|reject)$/u.test(path)) return canReview;
    if (/^\/api\/integrations\/[a-z_]+\/check$/u.test(path)) return role === "admin";
    return false;
  }
  if (method === "PATCH") {
    return canEdit && (/^\/api\/posts\/\d+$/u.test(path)
      || /^\/api\/meta\/comments\/[\w.-]+$/u.test(path)
      || /^\/api\/meta\/posts\/[\w.-]+$/u.test(path))
      || role === "admin" && /^\/api\/users\/\d+$/u.test(path);
  }
  if (method === "DELETE") {
    return canEdit && /^\/api\/meta\/comments\/[\w.-]+$/u.test(path)
      || canReview && /^\/api\/meta\/posts\/[\w.-]+$/u.test(path)
      || canEdit && /^\/api\/posts\/\d+\/image$/u.test(path);
  }
  return false;
}

function validateOperation(value: unknown, role: string): AssistantOperation {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, "L’assistant a proposé une action incomplète. Reformulez votre demande.");
  }
  const operation = value as Record<string, unknown>;
  if ((operation.method !== "POST" && operation.method !== "PATCH" && operation.method !== "DELETE")
    || typeof operation.path !== "string" || !isAllowedAssistantOperation(operation.method, operation.path, role)) {
    throw new HttpError(403, "Cette opération n’est pas disponible pour votre rôle ou n’est pas prise en charge.");
  }
  if (typeof operation.summary !== "string" || !operation.summary.trim() || operation.summary.length > 300
    || containsPersonalContact(operation.summary)) {
    throw new HttpError(502, "L’assistant n’a pas décrit clairement l’opération proposée.");
  }
  let payload: unknown;
  if (typeof operation.payload_json !== "string" || operation.payload_json.length > 6000) {
    throw new HttpError(502, "Les paramètres de l’opération sont invalides ou trop volumineux.");
  }
  try { payload = JSON.parse(operation.payload_json); }
  catch { throw new HttpError(502, "Les paramètres de l’opération ne sont pas un JSON valide."); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(502, "Les paramètres de l’opération doivent être un objet valide.");
  }
  const payloadText = JSON.stringify(payload);
  if (containsPersonalContact(payloadText)
    || /"(?:password|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|secret)"\s*:/iu.test(payloadText)) {
    throw new HttpError(400, "L’opération contient une coordonnée ou un secret interdit.");
  }
  if (operation.path === "/api/users" && Object.keys(payload).length > 0) {
    throw new HttpError(400, "Les informations du nouveau compte doivent être saisies dans le formulaire sécurisé de confirmation.");
  }
  return {
    method: operation.method,
    path: operation.path,
    summary: operation.summary.trim(),
    payload: payload as Record<string, unknown>,
  };
}

function validateAction(value: unknown, allowedViews: ChatView[], role: string): AssistantAction {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, "L’assistant a retourné une action invalide. Reformulez votre demande.");
  }
  const action = value as Record<string, unknown>;
  if (action.type === "open") action.type = "navigate";
  if (action.type === "none" && action.view === null && action.content === null
    && action.meta_post === null && action.operation === null) {
    return { type: "none", view: null, content: null, meta_post: null, operation: null };
  }
  if (action.type === "navigate" && isChatView(action.view) && allowedViews.includes(action.view)
    && action.content === null && action.meta_post === null && action.operation === null) {
    return { type: "navigate", view: action.view, content: null, meta_post: null, operation: null };
  }
  if ((action.type === "open_content_create" || action.type === "prepare_content")
    && action.view === "content" && allowedViews.includes("content") && action.operation === null && action.meta_post === null) {
    if (action.type === "open_content_create" && action.content === null) {
      return { type: "open_content_create", view: "content", content: null, meta_post: null, operation: null };
    }
    if (action.type === "prepare_content" && action.content && typeof action.content === "object" && !Array.isArray(action.content)) {
      const content = action.content as Record<string, unknown>;
      const fields = ["title", "objective", "tone", "audience", "brief"];
      if (fields.some((field) => typeof content[field] !== "string" || (content[field] as string).length > (field === "brief" ? 1200 : 240))) {
        return { type: "none", view: null, content: null, meta_post: null, operation: null };
      }
      if (fields.some((field) => containsPersonalContact(content[field] as string))) {
        return { type: "none", view: null, content: null, meta_post: null, operation: null };
      }
      if (content.channel !== "facebook") {
        return { type: "none", view: null, content: null, meta_post: null, operation: null };
      }
      return {
        type: "prepare_content",
        view: "content",
        content: {
          title: content.title as string,
          objective: content.objective as string,
          tone: content.tone as string,
          audience: content.audience as string,
          brief: content.brief as string,
          channel: content.channel,
        },
        meta_post: null,
        operation: null,
      };
    }
  }
  if (action.type === "prepare_content") {
    return { type: "none", view: null, content: null, meta_post: null, operation: null };
  }
  if (action.type === "prepare_meta_post" && action.view === "comments" && allowedViews.includes("comments")
    && action.content === null && action.operation === null && action.meta_post
    && typeof action.meta_post === "object" && !Array.isArray(action.meta_post)) {
    const metaPost = action.meta_post as Record<string, unknown>;
    if (typeof metaPost.message !== "string" || !metaPost.message.trim() || metaPost.message.length > 5000
      || containsPersonalContact(metaPost.message)) {
      throw new HttpError(502, "Le texte proposé pour la publication est invalide ou contient une coordonnée.");
    }
    return {
      type: "prepare_meta_post",
      view: "comments",
      content: null,
      meta_post: { message: metaPost.message.trim() },
      operation: null,
    };
  }
  if (action.type === "execute" && action.view === null && action.content === null && action.meta_post === null) {
    return {
      type: "execute",
      view: null,
      content: null,
      meta_post: null,
      operation: validateOperation(action.operation, role),
    };
  }
  if (typeof action.type === "string"
    && !["none", "navigate", "open_content_create", "prepare_content", "prepare_meta_post", "execute"].includes(action.type)
    && action.operation == null) {
    return { type: "none", view: null, content: null, meta_post: null, operation: null };
  }
  const actionType = typeof action.type === "string" ? ` « ${action.type} »` : "";
  throw new HttpError(403, `L’action${actionType} proposée est incompatible avec les autorisations ou les paramètres attendus. Reformulez la demande.`);
}

function parseReply(payload: Record<string, unknown>, provider: AiProviderConfig): { reply: string; action: unknown } {
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const firstChoice = choices[0] && typeof choices[0] === "object" ? choices[0] as Record<string, unknown> : {};
  const message = firstChoice.message && typeof firstChoice.message === "object" ? firstChoice.message as Record<string, unknown> : {};
  const content = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content.flatMap((part) => part && typeof part === "object"
        && typeof (part as Record<string, unknown>).text === "string"
        ? [(part as Record<string, unknown>).text as string]
        : []).join("\n")
      : "";
  if (!content) {
    throw new HttpError(502, `${provider.name} a répondu sans contenu exploitable.`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(content); }
  catch { throw new HttpError(502, `${provider.name} a répondu, mais le format JSON attendu est invalide.`); }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const result = parsed as Record<string, unknown>;
    if (typeof result.reply === "string" && result.action) return { reply: result.reply, action: result.action };
  }
  throw new HttpError(502, `${provider.name} a répondu, mais sans les champs « reply » et « action » attendus.`);
}

class AssistantProviderFailure extends Error {
  constructor(readonly publicError: HttpError, readonly canFallback: boolean) {
    super(publicError.message);
  }
}

async function requestAssistantReply(
  provider: AiProviderConfig,
  messages: Array<{ role: ChatRole | "system"; content: string }>,
  schema: Record<string, unknown>,
): Promise<{ reply: string; action: unknown }> {
  let response: Response;
  try {
    response = await fetch(`${provider.apiUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${provider.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: provider.model,
        messages,
        ...(provider.id === "deepseek" ? { thinking: { type: "disabled" } } : {}),
        response_format: provider.id === "openai"
          ? { type: "json_schema", json_schema: { name: "cabalou_site_assistant", strict: true, schema } }
          : { type: "json_object" },
        max_tokens: 1000,
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new AssistantProviderFailure(
      new HttpError(503, `${provider.name} est injoignable. Vérifiez la connexion puis réessayez.`),
      true,
    );
  }
  if (!response.ok) {
    const canFallback = response.status === 400 || response.status === 401 || response.status === 402
      || response.status === 403 || response.status === 404 || response.status === 408
      || response.status === 413 || response.status === 429 || response.status >= 500;
    throw new AssistantProviderFailure(await aiProviderError(response, provider.id), canFallback);
  }

  let payload: Record<string, unknown>;
  try {
    payload = await response.json() as Record<string, unknown>;
  } catch {
    throw new AssistantProviderFailure(
      new HttpError(502, `${provider.name} a retourné une réponse invalide.`),
      true,
    );
  }
  if (payload.error) {
    const providerError = payload.error && typeof payload.error === "object" && !Array.isArray(payload.error)
      ? payload.error as Record<string, unknown>
      : {};
    throw new AssistantProviderFailure(
      new HttpError(502, `${provider.name} a refusé la demande. Vérifiez l’accès au modèle configuré${typeof providerError.code === "string" ? ` (${providerError.code})` : ""}.`),
      true,
    );
  }
  try {
    return parseReply(payload, provider);
  } catch (error) {
    if (error instanceof HttpError) throw new AssistantProviderFailure(error, true);
    throw error;
  }
}

export async function chatWithSiteAssistant(data: Record<string, unknown>, role: string) {
  const providers = aiProviderCascade();
  let provider = providers[0];
  if (typeof data.message !== "string" || !data.message.trim() || data.message.length > 2000) {
    throw new HttpError(400, "Le message doit contenir au maximum 2 000 caractères.");
  }
  if (containsPersonalContact(data.message)) {
    throw new HttpError(400, "Ne transmettez pas de coordonnées personnelles ou de secret à l’assistant.");
  }
  const conversation = Array.isArray(data.conversation) ? data.conversation.slice(-10) : [];
  const history = conversation.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const entry = item as Record<string, unknown>;
    if ((entry.role !== "user" && entry.role !== "assistant") || typeof entry.content !== "string") return [];
    const content = entry.content.slice(0, 1800);
    if (containsPersonalContact(content)) throw new HttpError(400, "La conversation contient une coordonnée ou un secret. Effacez-la avant de continuer.");
    return [{ role: entry.role as ChatRole, content }];
  });
  const allowedViews = CHAT_VIEWS.filter((view) => (
    (view !== "users" || role === "admin")
    && (view !== "audit" || role === "admin" || role === "marketing_manager")
  ));
  const currentView = isChatView(data.current_view) && allowedViews.includes(data.current_view)
    ? data.current_view
    : "dashboard";
  const viewLabels: Record<ChatView, string> = {
    dashboard: "Vue d’ensemble",
    content: "Contenus",
    calendar: "Calendrier",
    comments: "Veille Meta",
    workflows: "Parcours métier",
    seo: "SEO & Google",
    reports: "Rapports mensuels",
    users: "Utilisateurs",
    audit: "Journal d’activité",
    integrations: "Intégrations",
  };
  const summary = await dashboard();
  const seo = summary.seo as { clicks: number | null; impressions: number | null; ctr: number | null; latest_date: string | null };
  const dateParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Libreville",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const datePart = (type: string) => dateParts.find((part) => part.type === type)?.value;
  const today = `${datePart("year")}-${datePart("month")}-${datePart("day")}`;
  const cabalouContext = [
    `Date du jour au Gabon (Africa/Libreville) : ${today}.`,
    `Écran actuellement ouvert : ${viewLabels[currentView]}.`,
    "Cabalou est une marque gabonaise. Cabalou Marketing OS sert à gérer les brouillons et validations de contenu Facebook, le calendrier éditorial, la veille Meta, les parcours métier, le suivi SEO, les rapports et les intégrations.",
    "Le Gabon se trouve en Afrique centrale, dans le bassin du Congo, et non en Amazonie. Ne confonds jamais ces régions; si un fait géographique précis n’est pas sûr, dis-le plutôt que de l’inventer.",
    "Activité principale à promouvoir : la réservation d’hébergements vérifiés sur Cabalou. Les idées de contenu doivent conduire vers la réservation, les logements vérifiés et les séjours au Gabon; ne les remplacer pas par des recettes, excursions ou concepts étrangers à Cabalou.",
    "Pour les idées marketing, tiens compte du Gabon et de l’Afrique centrale : ne propose pas d’hiver ni de saisons nordiques. N’invente jamais de caractéristiques, prix, disponibilités ou services des hébergements Cabalou.",
    `Résumé SEO disponible${seo.latest_date ? ` (dernière date : ${seo.latest_date})` : ""} : ${seo.clicks ?? "clics non disponibles"} clic(s), ${seo.impressions ?? "impressions non disponibles"} impression(s), CTR ${typeof seo.ctr === "number" ? formatPercent(seo.ctr) : "non disponible"}.`,
  ].join("\n");
  const instructions = [
    "Tu es l’assistant conversationnel de Cabalou. L’utilisateur peut te poser toute sorte de questions générales ou sur l’application.",
    cabalouContext,
    "Adopte le ton d’un interlocuteur humain, attentif et naturel, sans familiarité forcée ni formules répétitives. Réponds dans la langue de l’utilisateur, en français par défaut. Adapte le ton, la forme et la longueur à sa demande : une réponse directe pour une question simple, une explication structurée pour une demande complexe, et le format demandé lorsqu’il est pertinent.",
    "Pour répondre, examine soigneusement la demande, le contexte et les échanges précédents; vérifie la cohérence de ta réponse et distingue les faits des hypothèses. Pour les problèmes complexes, donne la conclusion et les raisons utiles sans exposer de raisonnement interne détaillé. Si une demande est ambiguë ou manque d’information essentielle, pose une question de clarification précise au lieu de deviner. Si tu n’es pas sûr, dis-le clairement.",
    "Pour les questions générales, réponds avec tes connaissances et aide sur des sujets variés (explications, conseils, idées, rédaction, traduction ou analyse). Pour les questions sur Cabalou, utilise uniquement les informations fournies ici et dans la conversation.",
    "Ta réponse finale doit être uniquement un objet JSON valide contenant exactement les champs « reply » (texte) et « action » (objet). L’objet action contient toujours « type », « view », « content », « meta_post » et « operation »; les propriétés non utilisées valent null. N’ajoute aucun texte avant ou après le JSON.",
    "Pour une question ou une conversation qui ne demande aucune action dans l’application, réponds normalement et utilise action.type=none avec view, content, meta_post et operation à null. Ne transforme pas une question générale en navigation ou en opération.",
    "La génération d’images n’est pas disponible dans Cabalou. Si on te demande si tu peux générer une image, réponds clairement que tu ne peux pas créer l’image ici, mais que tu peux aider à rédiger un prompt pour un outil d’image; utilise action.type=none.",
    "Pour ouvrir un écran, utilise toujours action.type=navigate avec view égal à l’identifiant exact d’une page autorisée; n’utilise jamais action.type=open.",
    "Tu ne peux utiliser que les informations de contexte ci-dessus et les messages fournis. N’affirme pas avoir consulté d’autres données en temps réel, modifié ou exécuté une opération.",
    "Tu peux proposer une navigation, préparer un brouillon local ou une seule opération de l’application à la fois. Toute écriture ou opération réelle attend une confirmation explicite dans l’interface.",
    "Ne prétends jamais qu’une opération a été effectuée avant la confirmation. Ne planifie pas plusieurs opérations dans une action et ne demande jamais de mot de passe, clé API, jeton, coordonnées client ou autre secret.",
    "N’invente jamais d’identifiant, de données de formulaire, de contenu ou de faits. Si un identifiant ou un champ requis manque, pose une question au lieu de produire une opération incomplète.",
    "Pour une opération, remplis action.type=execute et action.operation avec method, path, summary et payload_json (objet JSON encodé en chaîne). La summary doit décrire précisément l’effet et la cible; payload_json contient exactement les données nécessaires. Utilise uniquement les routes autorisées ci-dessous.",
    "Pour action.type=execute, action.view et action.content doivent être null; action.operation doit contenir l’opération. Pour les autres types d’action, action.operation doit être null. Exemple: execute avec view=null, content=null, method=POST, path=/api/posts et payload_json qui encode un objet JSON.",
    "Opérations disponibles: POST /api/posts (créer un brouillon), PATCH /api/posts/{id} (modifier un brouillon), POST /api/posts/{id}/submit, /approve, /reject (soumettre ou décider; reject attend reason), POST /api/posts/{id}/published-manual (published_url); POST /api/meta/posts (publier un texte sur Meta, message requis), PATCH /api/meta/posts/{id} (modifier le texte), DELETE /api/meta/posts/{id} (supprimer), POST /api/meta/posts/{id}/replace-media (remplacer les photos d’une publication, removed_attachment_ids requis), POST /api/meta/posts/{id}/comments (commenter, message requis), POST /api/meta/comments/{id}/reply (répondre, message requis), PATCH ou DELETE /api/meta/comments/{id} (modifier/supprimer).",
    "Autres opérations: POST /api/reports (enregistrer un rapport), POST /api/seo/manual (enregistrer une mesure), POST /api/workflows/{social|groups|b2b|reactivation|retargeting} (créer une fiche), POST /api/workflows/{module}/{id}/{action} (mettre à jour une fiche), POST /api/workflows/seo-targets (ajouter une cible), POST /api/workflows/seo-targets/{id} (mesure), POST /api/integrations/{id}/check (tester une intégration), PATCH /api/users/{id} (modifier un compte). Pour créer un compte, POST /api/users avec payload_json \"{}\" : l’utilisateur saisira les informations et le mot de passe dans le formulaire local de confirmation, jamais transmis au modèle. Pour la génération IA, utilise l’action prepare_content afin que l’utilisateur vérifie le texte dans l’éditeur.",
    "N’utilise pas d’opération pour le média fichier, l’authentification, les sessions ou les routes de lecture. Les opérations publier, répondre, modifier, rejeter ou supprimer doivent être décrites sans ambiguïté pour l’écran de confirmation.",
    "Si l’utilisateur demande d’ouvrir Veille Meta et de préparer une publication, propose prepare_meta_post avec view=comments et le texte rédigé dans meta_post.message; cela ouvre l’onglet demandé et préremplit la zone « Créer une publication ». Ne publie pas à ce stade : la publication ne part que lorsque l’utilisateur appuie ensuite sur Publier dans Veille Meta. Si le message manque, demande le contenu à rédiger; n’invente aucun fait sur les logements ou disponibilités.",
    "Si l’utilisateur demande explicitement de publier maintenant, de répondre à un commentaire, de modifier ou de supprimer un élément Meta, propose une seule action execute avec la route correspondante; le bouton de confirmation Cabalou est obligatoire avant tout appel. Ne remplace pas une demande de publication immédiate par une simple préparation du compositeur. Les actions /api/meta ont un effet externe; les actions workflows et published-manual ne font qu’enregistrer une étape ou un envoi déjà fait manuellement, elles n’envoient aucun message.",
    "Si l’utilisateur demande seulement de l’aide à la rédaction ou des idées, propose prepare_content. Si l’utilisateur demande explicitement de créer ou enregistrer un brouillon dans la bibliothèque et donne un titre, un canal et un texte, tu DOIS proposer execute avec POST /api/posts et placer ces valeurs telles quelles dans {title, channel, body}; destination_url peut être omis (Cabalou utilise https://cabalou.net/ par défaut). Exemple: « Enregistre ce brouillon Facebook, titre X, texte Y » => POST /api/posts avec payload_json {\"title\":\"X\",\"channel\":\"facebook\",\"body\":\"Y\"}. Ne demande pas d’objectif, de ton, d’audience ou de brief quand le texte du brouillon est déjà fourni; ne réécris pas le texte et ne choisis pas prepare_content dans ce cas. Si le titre, le canal ou le texte manque, demande uniquement le champ manquant.",
    "Si l’utilisateur demande d’ouvrir le formulaire de création sans demander de texte, propose open_content_create.",
    `Pages autorisées : ${allowedViews.map((view) => `${view} (${viewLabels[view]})`).join(", ")}.`,
    `Écran actuel : ${viewLabels[currentView]}.`,
    "Écrans : Vue d’ensemble (indicateurs), Contenus (brouillons et validations), Calendrier (dates souhaitées), Veille Meta (publications et commentaires de la Page), Parcours métier (suivis manuels), SEO & Google (cibles et mesures), Rapports mensuels (indicateurs d’équipe), Utilisateurs (comptes, administrateur seulement), Journal d’activité (actions tracées), Intégrations (états et tests de connexion).",
  ].join("\n");
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["reply", "action"],
    properties: {
      reply: { type: "string" },
      action: {
        type: "object",
        additionalProperties: false,
        required: ["type", "view", "content", "meta_post", "operation"],
        properties: {
          type: { type: "string", enum: ["none", "navigate", "open_content_create", "prepare_content", "prepare_meta_post", "execute"] },
          view: { type: ["string", "null"], enum: [...CHAT_VIEWS, null] },
          content: {
            type: ["object", "null"],
            additionalProperties: false,
            required: ["title", "objective", "tone", "audience", "brief", "channel"],
            properties: {
              title: { type: "string" },
              objective: { type: "string" },
              tone: { type: "string" },
              audience: { type: "string" },
              brief: { type: "string" },
              channel: { type: "string", enum: ["facebook"] },
            },
          },
          meta_post: {
            type: ["object", "null"],
            additionalProperties: false,
            required: ["message"],
            properties: { message: { type: "string" } },
          },
          operation: {
            type: ["object", "null"],
            additionalProperties: false,
            required: ["method", "path", "summary", "payload_json"],
            properties: {
              method: { type: "string", enum: ["POST", "PATCH", "DELETE"] },
              path: { type: "string" },
              summary: { type: "string" },
              payload_json: { type: "string" },
            },
          },
        },
      },
    },
  };

  const messages = [{ role: "system" as const, content: instructions }, ...history, { role: "user" as const, content: data.message.trim() }];
  let parsed: { reply: string; action: unknown } | undefined;
  let validatedAction: AssistantAction | undefined;
  const unavailableMessage = "Je ne peux pas répondre pour le moment. Réessaie dans un instant.";
  for (const [index, candidate] of providers.entries()) {
    provider = candidate;
    try {
      const candidateReply = await requestAssistantReply(provider, messages, schema);
      const reply = candidateReply.reply.trim();
      if (!reply || reply.length > 2500) throw new HttpError(502, "L’assistant a retourné une réponse trop longue ou vide.");
      if (containsPersonalContact(reply)) throw new HttpError(502, "La réponse contient une coordonnée ou un secret. Reformulez votre demande.");
      validatedAction = validateAction(candidateReply.action, allowedViews, role);
      parsed = { ...candidateReply, reply };
      break;
    } catch (error) {
      const canFallback = error instanceof AssistantProviderFailure
        ? error.canFallback
        : error instanceof HttpError && error.status === 502;
      if (!canFallback) throw error;
      if (index === providers.length - 1) throw new HttpError(503, unavailableMessage);
    }
  }
  if (!parsed || !validatedAction) throw new HttpError(503, unavailableMessage);
  return { reply: parsed.reply, action: validatedAction };
}
