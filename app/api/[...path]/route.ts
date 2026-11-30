import { NextRequest, NextResponse } from "next/server";
import {
  ACCESS_COOKIE_NAME, assertSameOrigin, authenticate, checkLoginRateLimit, clearLoginFailures, COOKIE_NAME, createSession,
  getSessionFromRequest, HttpError, REFRESH_COOKIE_NAME, requireRole, requireSession, setSessionCookie,
  clearSessionCookie, recordLoginFailure, ROLES_CAN_EDIT, type User,
} from "../../../lib/security";
import {
  auditEvents, dashboard, deletePost, deletePostImage, getPost, getPostImage, KPI_DEFINITIONS, latestIntegrationChecks,
  listListings, listPosts, listUsers, monthlyReport, recordAiGeneration, recordIntegrationCheck,
  recordManualPublication, recordMetaPublication, replaceSearchConsoleMetrics, reviewPost, saveMonthlyReport, savePost, savePostImage, saveSeoMetric, seoMetrics, deleteUser,
  submitPost, returnPostToDraft, updateUser,
} from "../../../lib/service";
import { createUser } from "../../../lib/service";
import {
  act, createB2B, createGroup, createReactivation, createRetargeting, createSeoTarget,
  createSocial, groupMatches, listWorkflowEvents, listWorkflows, recordSeoTarget,
} from "../../../lib/workflows";
import { initializeDatabase } from "../../../lib/db";
import {
  integrationStatus, testIntegration, generateContent, listMetaPageComments, listMetaScheduledPagePosts,
  listOlderMetaPostComments, listMetaPostComments, listMetaPostReactions, getMetaPostImage, getMetaPostVideo,
  listMetaPostPhotoAttachments, getMetaPostPhotoAttachment, replaceMetaPagePostPhotos, addMetaPostComment,
  replyToMetaComment, editMetaComment, publishMetaPagePost, publishMetaPageMedia,
  META_PAGE_ALBUM_MAX_PHOTOS, META_PAGE_IMAGE_MAX_BYTES, META_PAGE_MEDIA_REQUEST_MAX_BYTES, META_PAGE_VIDEO_MAX_BYTES,
  editMetaPagePost, deleteMetaPagePost, deleteMetaComment,
  fetchGoogleSearchConsoleMetrics, validateGoogleSearchConsoleDateRange,
} from "../../../lib/integrations";
import { SupabaseAuthError } from "../../../lib/supabase-auth";
import { chatWithSiteAssistant } from "../../../lib/site-assistant";

const JSON_LIMIT = 1_000_000;
const IMAGE_LIMIT = 2_500_000;
const corsSafeHeaders = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy": "default-src 'none'; img-src 'self' blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "Cache-Control": "no-store",
};

function json(data: unknown, status = 200, headers?: HeadersInit) {
  const merged = new Headers(corsSafeHeaders);
  new Headers(headers).forEach((value, key) => merged.set(key, value));
  return NextResponse.json(data, { status, headers: merged });
}

function pathInfo(request: NextRequest) {
  return new URL(request.url).pathname.split("/").filter(Boolean);
}

function asId(raw: string | undefined) {
  if (!raw || !/^[1-9]\d*$/.test(raw)) throw new HttpError(400, "Identifiant invalide.");
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) throw new HttpError(400, "Identifiant invalide.");
  return id;
}

function defaultSeoDateRange() {
  const end = new Date();
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCDate(end.getUTCDate() - 3);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 27);
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
}

async function body(request: NextRequest): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (!Number.isSafeInteger(length) || length < 0 || length > JSON_LIMIT) {
    throw new HttpError(400, "Requête trop volumineuse.");
  }
  if (!length && !request.body) return {};
  const raw = await readBoundedBody(request, JSON_LIMIT);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
  catch { throw new HttpError(400, "Corps JSON invalide."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "Le corps JSON doit être un objet.");
  }
  return value as Record<string, unknown>;
}

async function readBoundedBody(request: NextRequest, limit: number): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new HttpError(400, "Requête trop volumineuse.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

function role(user: User, roles: readonly string[]) {
  requireRole(user, roles);
}

function responseKey(key: string, value: unknown) {
  return { [key]: value };
}

function databaseErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError";
  return error.message
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, "[database URL redacted]")
    .replace(/\b(password|passwd|secret|token)\s*[=:]\s*\S+/gi, "$1=[redacted]");
}

function statusError(error: unknown, request: NextRequest) {
  if (error instanceof HttpError) return json({ error: error.message }, error.status);
  if (error instanceof SupabaseAuthError) return json({ error: error.message }, error.status);
  const code = databaseErrorCode(error);
  if (
    code === "23505"
    || (error instanceof Error && /UNIQUE constraint failed/.test(error.message))
  ) {
    const message = new URL(request.url).pathname.startsWith("/api/users")
      ? "Ce nom d’utilisateur existe déjà."
      : "Cette référence existe déjà.";
    return json({ error: message }, 409);
  }
  if (
    ["23502", "23503", "23514"].includes(code ?? "")
    || (error instanceof Error && /SQLITE_CONSTRAINT/.test(error.message))
  ) {
    return json({ error: "Cette opération ne respecte pas les contraintes de données." }, 400);
  }
  console.error("API request failed:", {
    path: new URL(request.url).pathname,
    name: error instanceof Error ? error.name : "UnknownError",
    code,
    message: safeErrorMessage(error),
  });
  return json({ error: "Une erreur interne est survenue." }, 500);
}

export async function GET(request: NextRequest) {
  try {
    const parts = pathInfo(request);
    const path = `/${parts.join("/")}`;
    if (path === "/api/session") {
      const current = await getSessionFromRequest(request, true);
      const response = json(current
        ? { authenticated: true, user: current.user, csrf: current.session.csrf }
        : { authenticated: false });
      if (current?.refreshedTokens) {
        setSessionCookie(response, request.cookies.get(COOKIE_NAME)!.value, current.refreshedTokens);
      } else if (
        !current
        && (request.cookies.has(ACCESS_COOKIE_NAME) || request.cookies.has(REFRESH_COOKIE_NAME))
      ) {
        clearSessionCookie(response);
      }
      return response;
    }

    await initializeDatabase();
    const { user } = await requireSession(request);
    if (path === "/api/dashboard") return json({ dashboard: await dashboard() });
    if (parts[1] === "meta" && parts[2] === "posts" && parts[4] === "attachments" && parts.length === 5) {
      role(user, ["admin", "marketing_manager"]);
      return json(await listMetaPostPhotoAttachments(parts[3]));
    }
    if (parts[1] === "meta" && parts[2] === "posts" && parts[4] === "attachments" && parts.length === 6) {
      role(user, ["admin", "marketing_manager"]);
      const image = await getMetaPostPhotoAttachment(parts[3], parts[5]);
      const body = new Uint8Array(image.bytes.length);
      body.set(image.bytes);
      return new NextResponse(body, {
        status: 200,
        headers: new Headers({
          ...corsSafeHeaders,
          "Content-Type": image.type,
          "Cache-Control": "private, no-store",
        }),
      });
    }
    if (parts[1] === "meta" && parts[2] === "posts" && parts[4] === "image" && parts.length === 5) {
      const image = await getMetaPostImage(parts[3]);
      const body = new Uint8Array(image.data.length);
      body.set(image.data);
      return new NextResponse(body, {
        status: 200,
        headers: new Headers({
          ...corsSafeHeaders,
          "Content-Type": image.mime,
          "Cache-Control": "private, no-store",
        }),
      });
    }
    if (parts[1] === "meta" && parts[2] === "posts" && parts[4] === "video" && parts.length === 5) {
      const video = await getMetaPostVideo(parts[3], request.headers.get("range") ?? undefined);
      const headers = new Headers({
        ...corsSafeHeaders,
        "Content-Type": video.mime,
        "Cache-Control": "private, no-store",
      });
      if (video.contentLength) headers.set("Content-Length", video.contentLength);
      if (video.contentRange) headers.set("Content-Range", video.contentRange);
      if (video.acceptRanges) headers.set("Accept-Ranges", video.acceptRanges);
      return new NextResponse(video.body, { status: video.status, headers });
    }
    if (parts[1] === "meta" && parts[2] === "comments" && parts.length === 3) {
      const searchParams = new URL(request.url).searchParams;
      const after = searchParams.get("after") ?? undefined;
      return json(await listMetaPageComments(after, searchParams.get("refresh") === "1"));
    }
    if (path === "/api/meta/scheduled-posts") return json(await listMetaScheduledPagePosts());
    if (parts[1] === "meta" && parts[2] === "posts" && parts[4] === "comments" && parts.length === 5) {
      const after = new URL(request.url).searchParams.get("after") ?? undefined;
      return json(after
        ? await listOlderMetaPostComments(parts[3], after)
        : await listMetaPostComments(parts[3]));
    }
    if (parts[1] === "meta" && parts[2] === "posts" && parts[4] === "reactions" && parts.length === 5) {
      const after = new URL(request.url).searchParams.get("after") ?? undefined;
      return json(await listMetaPostReactions(parts[3], after));
    }
    if (path === "/api/posts") return json({ posts: await listPosts() });
    if (path === "/api/listings") return json({ listings: await listListings() });
    if (path === "/api/seo") {
      const url = new URL(request.url);
      const start = url.searchParams.get("start_date");
      const end = url.searchParams.get("end_date");
      const range = start === null && end === null
        ? defaultSeoDateRange()
        : validateGoogleSearchConsoleDateRange(start, end);
      const google = integrationStatus().find((item) => item.id === "google_search_console");
      return json({
        ...await seoMetrics(range.startDate, range.endDate),
        configured: Boolean(google && google.missing_environment.length === 0),
        start_date: range.startDate,
        end_date: range.endDate,
      });
    }
    if (path === "/api/reports") {
      const month = new URL(request.url).searchParams.get("month") ?? new Date().toISOString().slice(0, 7);
      return json({ definitions: KPI_DEFINITIONS, report: await monthlyReport(month) });
    }
    if (path === "/api/seo/manual") throw new HttpError(405, "Méthode non autorisée.");
    if (path === "/api/users") {
      role(user, ["admin"]);
      return json({ users: await listUsers() });
    }
    if (path === "/api/workflows") return json(await listWorkflows(user.role !== "viewer"));
    if (parts[1] === "workflows" && parts[4] === "events" && parts.length === 5) {
      return json({ events: await listWorkflowEvents(parts[2], asId(parts[3]), user.role !== "viewer") });
    }
    if (path === "/api/integrations") {
      const checks = await latestIntegrationChecks();
      const integrations = integrationStatus().map((item) => {
        const check = checks[item.id] ?? null;
        const configured = item.missing_environment.length === 0;
        if (user.role === "admin") return { ...item, configured, last_check: check };
        return {
          id: item.id,
          name: item.name,
          description: item.description,
          active: item.active,
          status: item.status,
          configured,
          last_check: check ? { checked_at: check.checked_at, succeeded: check.succeeded } : null,
        };
      });
      return json({ integrations });
    }
    if (path === "/api/audit") {
      role(user, ["admin", "marketing_manager"]);
      return json({ events: await auditEvents() });
    }
    if (parts[1] === "posts" && parts.length === 4 && parts[3] === "image") {
      const image = await getPostImage(asId(parts[2]));
      if (!image) throw new HttpError(404, "Photo introuvable.");
      return new NextResponse(new Uint8Array(image.data), {
        status: 200,
        headers: new Headers({ ...corsSafeHeaders, "Content-Type": image.mime, "Cache-Control": "private, no-store" }),
      });
    }
    if (parts[1] === "workflows" && parts[2] === "groups" && parts[4] === "matches") {
      return json({ listings: await groupMatches(asId(parts[3])) });
    }
    throw new HttpError(404, "Ressource API introuvable.");
  } catch (error) { return statusError(error, request); }
}

export async function POST(request: NextRequest) {
  try {
    await initializeDatabase();
    const parts = pathInfo(request);
    const path = `/${parts.join("/")}`;
    if (path === "/api/login") {
      assertSameOrigin(request);
      checkLoginRateLimit("local");
      const data = await body(request);
      const username = typeof data.username === "string" ? data.username.slice(0, 80).trim() : "";
      const password = typeof data.password === "string" ? data.password : "";
      const authenticated = username ? await authenticate(username, password) : null;
      if (!authenticated) {
        recordLoginFailure("local");
        throw new HttpError(401, "Identifiants invalides ou compte Cabalou non activé.");
      }
      clearLoginFailures("local");
      const session = createSession(authenticated.user.id);
      const response = json({ authenticated: true, user: authenticated.user, csrf: session.csrf });
      setSessionCookie(response, session.token, authenticated.auth);
      return response;
    }
    const { user } = await requireSession(request, true);
    if (path === "/api/logout") {
      const response = json({ ok: true });
      clearSessionCookie(response);
      return response;
    }
    if (path === "/api/seo/sync") {
      role(user, ["admin", "marketing_manager"]);
      const data = await body(request);
      const range = validateGoogleSearchConsoleDateRange(data.start_date, data.end_date);
      const { metrics, dailyMetrics } = await fetchGoogleSearchConsoleMetrics(range.startDate, range.endDate);
      return json(await replaceSearchConsoleMetrics(user.id, range.startDate, range.endDate, metrics, dailyMetrics));
    }
    if (path === "/api/assistant/chat") {
      return json(await chatWithSiteAssistant(await body(request), user.role));
    }
    if (parts[1] === "meta" && parts[2] === "posts" && parts[4] === "replace-media" && parts.length === 5) {
      role(user, ["admin", "marketing_manager"]);
      const data = await body(request);
      return json(responseKey("post", await replaceMetaPagePostPhotos(parts[3], data.message, data.removed_attachment_ids)));
    }
    if (parts[1] === "meta" && parts[2] === "posts" && parts.length === 3) {
      role(user, ROLES_CAN_EDIT);
      if ((request.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
        const contentLength = request.headers.get("content-length");
        if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > META_PAGE_MEDIA_REQUEST_MAX_BYTES)) {
          throw new HttpError(400, "Le fichier est trop volumineux pour être envoyé.");
        }
        const raw = Buffer.from(await readBoundedBody(request, META_PAGE_MEDIA_REQUEST_MAX_BYTES));
        let form: FormData;
        try {
          form = await new Request("http://cabalou.local", {
            method: "POST",
            headers: { "Content-Type": request.headers.get("content-type")! },
            body: raw,
          }).formData();
        } catch {
          throw new HttpError(400, "Le formulaire de publication média est invalide.");
        }
        const message = form.get("message");
        const selectedMedia = form.getAll("media");
        const scheduledAt = form.get("scheduled_publish_time");
        if (scheduledAt !== null && typeof scheduledAt !== "string") {
          throw new HttpError(400, "La date de programmation est invalide.");
        }
        const files = selectedMedia.filter((item): item is File => item instanceof File);
        if (typeof message !== "string" || !selectedMedia.length || files.length !== selectedMedia.length) {
          throw new HttpError(400, "Ajoutez des photos ou une vidéo à la publication.");
        }
        if (files.length > META_PAGE_ALBUM_MAX_PHOTOS) {
          throw new HttpError(400, `Vous pouvez ajouter jusqu’à ${META_PAGE_ALBUM_MAX_PHOTOS} photos dans une publication.`);
        }
        const hasVideo = files.some((file) => file.type === "video/mp4");
        const allImages = files.every((file) => file.type === "image/jpeg" || file.type === "image/png");
        if ((!allImages && !hasVideo) || (hasVideo && files.length !== 1)) {
          throw new HttpError(400, "Ajoutez plusieurs photos JPEG/PNG, ou une seule vidéo MP4, sans mélanger les formats.");
        }
        const media = [];
        for (const file of files) {
          const isVideo = file.type === "video/mp4";
          const sizeLimit = isVideo ? META_PAGE_VIDEO_MAX_BYTES : META_PAGE_IMAGE_MAX_BYTES;
          if (!file.size || file.size > sizeLimit) {
            throw new HttpError(400, isVideo ? "La vidéo MP4 ne doit pas dépasser 100 Mo." : "Chaque photo ne doit pas dépasser 10 Mo.");
          }
          const bytes = new Uint8Array(await file.arrayBuffer());
          const validJpeg = file.type === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
          const validPng = file.type === "image/png"
            && bytes.length >= 8
            && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
            && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
          const validMp4 = isVideo && bytes.length >= 12
            && String.fromCharCode(...bytes.slice(4, 8)) === "ftyp";
          if (!validJpeg && !validPng && !validMp4) {
            throw new HttpError(400, "Le contenu d’un fichier ne correspond pas à une image JPEG/PNG ou une vidéo MP4 valide.");
          }
          const filename = file.name.replace(/[^\w.-]/g, "_").slice(0, 120) || (validMp4 ? "video.mp4" : "photo");
          media.push({ name: filename, type: file.type, bytes });
        }
        return json(responseKey("post", await publishMetaPageMedia(message, media, scheduledAt ?? undefined)));
      }
      const data = await body(request);
      return json(responseKey("post", await publishMetaPagePost(data.message, data.scheduled_publish_time)));
    }
    const data = await body(request);
    if (path === "/api/users") {
      role(user, ["admin"]);
      const id = await createUser(user.id, data);
      const created = (await listUsers()).find((item) => item.id === id);
      return json(responseKey("user", created));
    }
    if (path === "/api/posts") {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("post", await savePost(user.id, null, data)));
    }
    if (path === "/api/reports") {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("report", await saveMonthlyReport(user.id, data)));
    }
    if (path === "/api/seo/manual") {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("metric", await saveSeoMetric(user.id, data)));
    }
    if (path === "/api/ai/generate-content") {
      role(user, ROLES_CAN_EDIT);
      const generated = await generateContent(data);
      await recordAiGeneration(user.id, generated.model, String(data.channel ?? ""), generated.listingId);
      return json(responseKey("generation", generated));
    }
    if (parts[1] === "meta" && parts[2] === "posts" && parts[4] === "comments" && parts.length === 5) {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("comment", await addMetaPostComment(parts[3], data.message)));
    }
    if (parts[1] === "workflows") {
      role(user, ROLES_CAN_EDIT);
      let result: unknown;
      let key = "workflow";
      if (parts[2] === "seo-targets" && parts.length === 3) {
        result = await createSeoTarget(user.id, data); key = "seo_target";
      } else if (parts[2] === "seo-targets" && parts.length === 4) {
        result = await recordSeoTarget(user.id, asId(parts[3]), data); key = "seo_target";
      } else if (parts.length === 3) {
        const creators: Record<string, (actor: number, input: Record<string, unknown>) => unknown> = {
          social: async (actor, input) => await createSocial(actor, input),
          groups: async (actor, input) => await createGroup(actor, input),
          b2b: async (actor, input) => await createB2B(actor, input),
          reactivation: async (actor, input) => await createReactivation(actor, input),
          retargeting: async (actor, input) => await createRetargeting(actor, input),
        };
        const creator = creators[parts[2]];
        if (!creator) throw new HttpError(400, "Parcours métier inconnu.");
        result = await creator(user.id, data); key = parts[2];
      } else if (parts.length === 5) {
        result = await act(user.id, parts[2], asId(parts[3]), parts[4], data);
      } else throw new HttpError(404, "Ressource API introuvable.");
      return json(responseKey(key, result));
    }
    if (parts[1] === "integrations" && parts[3] === "check" && parts.length === 4) {
      role(user, ["admin"]);
      try {
        const result = await testIntegration(parts[2]);
        await recordIntegrationCheck(user.id, parts[2], true, result.message);
        return json(responseKey("integration", result));
      } catch (error) {
        await recordIntegrationCheck(user.id, parts[2], false, error instanceof Error ? error.message : "Vérification échouée.");
        throw error;
      }
    }
    if (parts[1] === "meta" && parts[2] === "comments" && parts[4] === "reply" && parts.length === 5) {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("reply", await replyToMetaComment(parts[3], data.message)));
    }
    if (parts[1] === "posts" && parts[3] === "submit" && parts.length === 4) {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("post", await submitPost(user.id, asId(parts[2]))));
    }
    if (parts[1] === "posts" && parts[3] === "draft" && parts.length === 4) {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("post", await returnPostToDraft(user.id, asId(parts[2]))));
    }
    if (parts[1] === "posts" && parts[3] === "publish-meta" && parts.length === 4) {
      role(user, ROLES_CAN_EDIT);
      const id = asId(parts[2]);
      const post = await getPost(id);
      if (!post) throw new HttpError(404, "Contenu introuvable.");
      if (post.status !== "approved") throw new HttpError(400, "Seul un contenu approuvé peut être publié.");
      const image = await getPostImage(id);
      const scheduledAt = data.scheduled_publish_time
        ?? (post.scheduled_date
          ? `${post.scheduled_date}T${typeof post.scheduled_time === "string" && post.scheduled_time ? post.scheduled_time : "10:00"}:00+01:00`
          : undefined);
      if (image) {
        await publishMetaPageMedia(
          post.body,
          { name: `cabalou-${id}.jpg`, type: "image/jpeg", bytes: image.data },
          scheduledAt,
        );
      } else {
        await publishMetaPagePost(post.body, scheduledAt);
      }
      return json(responseKey("post", await recordMetaPublication(user.id, id, Boolean(scheduledAt))));
    }
    if (parts[1] === "posts" && parts[3] === "approve" && parts.length === 4) {
      return json(responseKey("post", await reviewPost(user.id, user.role, asId(parts[2]), true)));
    }
    if (parts[1] === "posts" && parts[3] === "reject" && parts.length === 4) {
      const reason = typeof data.reason === "string" ? data.reason : "";
      return json(responseKey("post", await reviewPost(user.id, user.role, asId(parts[2]), false, reason)));
    }
    if (parts[1] === "posts" && parts[3] === "published-manual" && parts.length === 4) {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("post", await recordManualPublication(user.id, asId(parts[2]), data.published_url)));
    }
    throw new HttpError(404, "Ressource API introuvable.");
  } catch (error) { return statusError(error, request); }
}

export async function PATCH(request: NextRequest) {
  try {
    await initializeDatabase();
    const { user } = await requireSession(request, true);
    const parts = pathInfo(request);
    const data = await body(request);
    if (parts[1] === "users" && parts.length === 3) {
      role(user, ["admin"]);
      return json(responseKey("user", await updateUser(user.id, asId(parts[2]), data)));
    }
    if (parts[1] === "posts" && parts.length === 3) {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("post", await savePost(user.id, asId(parts[2]), data)));
    }
    if (parts[1] === "meta" && parts[2] === "comments" && parts.length === 4) {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("comment", await editMetaComment(parts[3], data.message)));
    }
    if (parts[1] === "meta" && parts[2] === "posts" && parts.length === 4) {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("post", await editMetaPagePost(parts[3], data.message)));
    }
    throw new HttpError(404, "Ressource API introuvable.");
  } catch (error) { return statusError(error, request); }
}

export async function PUT(request: NextRequest) {
  try {
    await initializeDatabase();
    const { user } = await requireSession(request, true);
    const parts = pathInfo(request);
    role(user, ROLES_CAN_EDIT);
    if (parts[1] !== "posts" || parts.length !== 4 || parts[3] !== "image") {
      throw new HttpError(404, "Ressource API introuvable.");
    }
    const mime = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (mime !== "image/jpeg") throw new HttpError(400, "Envoyez une photo recadrée au format JPEG.");
    const rawLength = request.headers.get("content-length");
    const declaredLength = rawLength === null ? null : Number(rawLength);
    if (declaredLength !== null && (!Number.isSafeInteger(declaredLength) || declaredLength < 4 || declaredLength > IMAGE_LIMIT)) {
      throw new HttpError(400, "La photo doit peser au maximum 2,5 Mo.");
    }
    const bytes = Buffer.from(await readBoundedBody(request, IMAGE_LIMIT));
    if (declaredLength !== null && bytes.length !== declaredLength) throw new HttpError(400, "La photo reçue est incomplète.");
    await savePostImage(user.id, asId(parts[2]), bytes, mime);
    return json({ ok: true });
  } catch (error) { return statusError(error, request); }
}

export async function DELETE(request: NextRequest) {
  try {
    await initializeDatabase();
    const { user } = await requireSession(request, true);
    const parts = pathInfo(request);
    if (parts[1] === "meta" && parts[2] === "posts" && parts.length === 4) {
      role(user, ["admin", "marketing_manager"]);
      return json(responseKey("post", await deleteMetaPagePost(parts[3])));
    }
    if (parts[1] === "meta" && parts[2] === "comments" && parts.length === 4) {
      role(user, ROLES_CAN_EDIT);
      return json(responseKey("comment", await deleteMetaComment(parts[3], ["admin", "marketing_manager"].includes(user.role))));
    }
    role(user, ROLES_CAN_EDIT);
    if (parts[1] === "users" && parts.length === 3) {
      role(user, ["admin"]);
      return json(responseKey("user", await deleteUser(user.id, asId(parts[2]))));
    }
    if (parts[1] === "posts" && parts.length === 3) {
      return json(responseKey("post", await deletePost(user.id, asId(parts[2]))));
    }
    if (parts[1] !== "posts" || parts.length !== 4 || parts[3] !== "image") {
      throw new HttpError(404, "Ressource API introuvable.");
    }
    await deletePostImage(user.id, asId(parts[2]));
    return json({ ok: true });
  } catch (error) { return statusError(error, request); }
}
