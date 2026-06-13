import FormData from "form-data";
import axios, { AxiosInstance } from "axios";
import { readFileSync } from "fs";
import { basename, extname } from "path";
import {
  filterWorkspace,
  filterSpace,
  filterGroup,
  filterPage,
  filterComment,
  filterSearchResult,
} from "./lib/filters.js";
import { convertProseMirrorToMarkdown } from "./lib/markdown-converter.js";
import {
  updatePageContentRealtime,
  replacePageContent,
  markdownToProseMirror,
  mutatePageContent,
} from "./lib/collaboration.js";
import { applyTextEdits, TextEdit, TextEditResult } from "./lib/json-edit.js";
import { getCollabToken, performLogin } from "./lib/auth-utils.js";

export class DocmostClient {
  private client: AxiosInstance;
  private token: string | null = null;
  private apiUrl: string;
  private email: string;
  private password: string;

  constructor(baseURL: string, email: string, password: string) {
    this.apiUrl = baseURL;
    this.email = email;
    this.password = password;
    this.client = axios.create({
      baseURL,
      headers: {
        "Content-Type": "application/json",
      },
    });

    // Re-authenticate transparently on a 401/403 once: the JWT authToken can
    // expire while the server is long-running, after which every cached-token
    // request would otherwise fail until a manual restart. On such a response,
    // clear the stale token, perform a fresh login, and replay the original
    // request exactly once (guarded by config._retry to avoid infinite loops;
    // the login request itself is never retried).
    this.client.interceptors.response.use(
      (response) => response,
      async (error) => {
        const config = error.config;
        const status = error.response?.status;
        const isAuthError = status === 401 || status === 403;
        const isLoginRequest =
          typeof config?.url === "string" && config.url.includes("/auth/login");

        if (config && isAuthError && !config._retry && !isLoginRequest) {
          config._retry = true;
          // Drop the stale token + Authorization header before re-login.
          this.token = null;
          delete this.client.defaults.headers.common["Authorization"];
          try {
            await this.login();
          } catch (loginError) {
            // Re-login failed: surface the original error to the caller.
            return Promise.reject(error);
          }
          // Re-issue the original request with the freshly minted Bearer token.
          config.headers = config.headers || {};
          config.headers["Authorization"] = `Bearer ${this.token}`;
          return this.client.request(config);
        }

        return Promise.reject(error);
      },
    );
  }

  /** Application base URL (API URL without the /api suffix). */
  get appUrl(): string {
    return this.apiUrl.replace(/\/api\/?$/, "");
  }

  async login() {
    this.token = await performLogin(this.apiUrl, this.email, this.password);
    this.client.defaults.headers.common["Authorization"] =
      `Bearer ${this.token}`;
  }

  async ensureAuthenticated() {
    if (!this.token) {
      await this.login();
    }
  }

  /**
   * Fetch a collaboration token, transparently re-authenticating once on a
   * 401/403. getCollabToken() uses bare axios internally, so it is NOT covered
   * by this.client's response interceptor; this helper replicates that
   * behaviour for collab-token requests: ensure a token, try once, and on an
   * expired-token auth error perform a fresh login and retry exactly once.
   */
  private async getCollabTokenWithReauth(): Promise<string> {
    await this.ensureAuthenticated();
    try {
      return await getCollabToken(this.apiUrl, this.token!);
    } catch (e) {
      // getCollabToken wraps the AxiosError in a plain Error but attaches the
      // HTTP status as `.status`, so detect an auth failure via either the raw
      // AxiosError shape OR the attached status.
      const axiosStatus = axios.isAxiosError(e) ? e.response?.status : undefined;
      const attachedStatus = (e as any)?.status;
      const isAuthError =
        axiosStatus === 401 ||
        axiosStatus === 403 ||
        attachedStatus === 401 ||
        attachedStatus === 403;
      if (isAuthError) {
        await this.login();
        return await getCollabToken(this.apiUrl, this.token!);
      }
      throw e;
    }
  }

  /**
   * Generic pagination handler for Docmost API endpoints
   */
  async paginateAll<T = any>(
    endpoint: string,
    basePayload: Record<string, any> = {},
    limit: number = 100,
  ): Promise<T[]> {
    await this.ensureAuthenticated();

    const clampedLimit = Math.max(1, Math.min(100, limit));

    // Hard ceiling on the number of pages to fetch: guards against a server
    // that returns a perpetually-true hasNextPage (which would otherwise loop
    // forever and accumulate duplicates).
    const MAX_PAGES = 50;

    let page = 1;
    let allItems: T[] = [];
    let hasNextPage = true;

    while (hasNextPage && page <= MAX_PAGES) {
      const response = await this.client.post(endpoint, {
        ...basePayload,
        limit: clampedLimit,
        page,
      });

      const data = response.data;
      const items = data.data?.items || data.items || [];
      const meta = data.data?.meta || data.meta;

      allItems = allItems.concat(items);

      // Stop if the page is empty or shorter than the requested size: a full
      // page worth of items is the only situation where another page can exist,
      // so this defends against a stuck hasNextPage flag in addition to it.
      if (items.length === 0 || items.length < clampedLimit) {
        break;
      }

      hasNextPage = meta?.hasNextPage || false;
      page++;
    }

    return allItems;
  }

  async getWorkspace() {
    await this.ensureAuthenticated();
    const response = await this.client.post("/workspace/info", {});
    return {
      data: filterWorkspace(response.data?.data ?? response.data),
      success: response.data.success,
    };
  }

  async getSpaces() {
    const spaces = await this.paginateAll("/spaces", {});
    return spaces.map((space) => filterSpace(space));
  }

  async getGroups() {
    const groups = await this.paginateAll("/groups", {});
    return groups.map((group) => filterGroup(group));
  }

  /**
   * List most recent pages (bounded). Fetching the whole space can exceed
   * MCP response/time limits on large instances, so a single bounded page
   * of results is returned (default 50, max 100).
   */
  async listPages(spaceId?: string, limit: number = 50) {
    await this.ensureAuthenticated();
    const clampedLimit = Math.max(1, Math.min(100, limit));
    const payload: Record<string, any> = { limit: clampedLimit, page: 1 };
    if (spaceId) payload.spaceId = spaceId;
    const response = await this.client.post("/pages/recent", payload);
    const data = response.data;
    const items = data.data?.items || data.items || [];
    return items.map((page: any) => filterPage(page));
  }

  async listSidebarPages(spaceId: string, pageId: string) {
    await this.ensureAuthenticated();
    const response = await this.client.post("/pages/sidebar-pages", {
      spaceId,
      pageId,
      page: 1,
    });
    return response.data?.data?.items || [];
  }

  /** Raw page info including the ProseMirror JSON content and slugId. */
  async getPageRaw(pageId: string) {
    await this.ensureAuthenticated();
    const response = await this.client.post("/pages/info", { pageId });
    return response.data?.data ?? response.data;
  }

  async getPage(pageId: string) {
    await this.ensureAuthenticated();
    const resultData = await this.getPageRaw(pageId);

    let content = resultData.content
      ? convertProseMirrorToMarkdown(resultData.content)
      : "";

    // Always fetch subpages to provide context to the agent
    let subpages: any[] = [];
    try {
      subpages = await this.listSidebarPages(resultData.spaceId, pageId);
    } catch (e: any) {
      console.warn("Failed to fetch subpages:", e);
    }

    // Resolve subpages if the placeholder exists
    if (content && content.includes("{{SUBPAGES}}")) {
      if (subpages && subpages.length > 0) {
        const list = subpages
          .map((p: any) => `- [${p.title}](page:${p.id})`)
          .join("\n");
        content = content.replace("{{SUBPAGES}}", `### Subpages\n${list}`);
      } else {
        content = content.replace("{{SUBPAGES}}", "");
      }
    }

    return {
      data: filterPage(resultData, content, subpages),
      success: true,
    };
  }

  /** Page info + raw ProseMirror JSON content (lossless representation). */
  async getPageJson(pageId: string) {
    const data = await this.getPageRaw(pageId);
    return {
      id: data.id,
      slugId: data.slugId,
      title: data.title,
      parentPageId: data.parentPageId,
      spaceId: data.spaceId,
      updatedAt: data.updatedAt,
      content: data.content || { type: "doc", content: [] },
    };
  }

  /**
   * Create a new page with title and content.
   * Uses the /pages/import workaround (the only endpoint accepting content),
   * then moves the page and restores the exact title: the import endpoint
   * derives the title from the FILENAME and replaces spaces with
   * underscores, so we explicitly re-set it via /pages/update afterwards.
   */
  async createPage(
    title: string,
    content: string,
    spaceId: string,
    parentPageId?: string,
  ) {
    await this.ensureAuthenticated();

    if (parentPageId) {
      try {
        await this.getPage(parentPageId);
      } catch (e) {
        throw new Error(`Parent page with ID ${parentPageId} not found.`);
      }
    }

    // 1. Create content via Import (using multipart/form-data).
    // Build a FRESH FormData per send attempt: a FormData body is a single-use
    // stream consumed on the first send, so it cannot be replayed by
    // this.client's response interceptor (replay fails with 'socket hang up').
    // Multipart re-auth is therefore done here with bare axios and an explicit
    // one-shot 401/403 retry that rebuilds the body.
    const fileContent = Buffer.from(content, "utf-8");
    const buildForm = () => {
      const form = new FormData();
      form.append("spaceId", spaceId);
      form.append("file", fileContent, {
        filename: `${title || "import"}.md`,
        contentType: "text/markdown",
      });
      return form;
    };

    const importUrl = `${this.apiUrl}/pages/import`;
    let response;
    try {
      // Call buildForm() ONCE per attempt and reuse the instance for both
      // getHeaders() and the body so the Content-Type boundary matches the body.
      const form = buildForm();
      response = await axios.post(importUrl, form, {
        headers: { ...form.getHeaders(), Authorization: `Bearer ${this.token}` },
      });
    } catch (error) {
      // On an expired-token auth error, re-login and retry exactly once with a
      // freshly-rebuilt FormData (the previous one was already consumed).
      if (
        axios.isAxiosError(error) &&
        (error.response?.status === 401 || error.response?.status === 403)
      ) {
        await this.login();
        const form2 = buildForm();
        response = await axios.post(importUrl, form2, {
          headers: {
            ...form2.getHeaders(),
            Authorization: `Bearer ${this.token}`,
          },
        });
      } else {
        throw error;
      }
    }
    const newPageId = (response.data?.data ?? response.data).id;

    // 2. Move to parent if needed
    if (parentPageId) {
      await this.movePage(newPageId, parentPageId);
    }

    // 3. Restore the exact title (import mangles spaces into underscores)
    if (title) {
      await this.client.post("/pages/update", { pageId: newPageId, title });
    }

    return this.getPage(newPageId);
  }

  /**
   * Update a page's content from markdown and optionally its title.
   * NOTE: full re-import — block ids regenerate. For surgical changes
   * use editPageText / updatePageJson instead.
   */
  async updatePage(pageId: string, content: string, title?: string) {
    await this.ensureAuthenticated();

    if (title) {
      await this.client.post("/pages/update", { pageId, title });
    }

    let collabToken = "";
    try {
      collabToken = await this.getCollabTokenWithReauth();
      await updatePageContentRealtime(pageId, content, collabToken, this.apiUrl);
    } catch (error: any) {
      // Verbose diagnostics (incl. anything that could expose a token prefix)
      // are gated behind DEBUG; the thrown Error below stays intact.
      if (process.env.DEBUG) {
        console.error(
          "Failed to update page content via realtime collaboration:",
          error,
        );
      }
      const tokenPreview = collabToken
        ? collabToken.substring(0, 15) + "..."
        : "null";
      throw new Error(
        `Failed to update page content: ${error.message} (Token: ${tokenPreview})`,
      );
    }

    return {
      success: true,
      modified: true,
      message: "Page updated successfully.",
      pageId: pageId,
    };
  }

  /** Replace page content with a raw ProseMirror JSON document (lossless). */
  async updatePageJson(pageId: string, doc: any, title?: string) {
    await this.ensureAuthenticated();

    // Validate the document shape before a full overwrite: a malformed doc
    // would otherwise silently corrupt the page (full-overwrite is the
    // documented behaviour; no optimistic-concurrency is applied here).
    if (
      !doc ||
      typeof doc !== "object" ||
      doc.type !== "doc" ||
      !Array.isArray(doc.content) ||
      !doc.content.every(
        (n: any) =>
          n && typeof n === "object" && typeof n.type === "string",
      )
    ) {
      throw new Error(
        'content must be a ProseMirror document ({"type":"doc","content":[...]}) ' +
          "where content is an array of nodes each having a string `type`",
      );
    }

    if (title) {
      await this.client.post("/pages/update", { pageId, title });
    }

    const collabToken = await this.getCollabTokenWithReauth();
    await replacePageContent(pageId, doc, collabToken, this.apiUrl);

    return {
      success: true,
      modified: true,
      message: "Page content replaced from ProseMirror JSON.",
      pageId,
    };
  }

  /**
   * Surgical text edits: find/replace inside text nodes of the live
   * document. Preserves all block ids, marks, callouts and tables.
   */
  async editPageText(pageId: string, edits: TextEdit[]) {
    await this.ensureAuthenticated();

    const collabToken = await this.getCollabTokenWithReauth();

    // Apply the edits against the LIVE synced document, not the debounced REST
    // snapshot, so concurrent human edits/comments are preserved. applyTextEdits
    // throws descriptive errors on zero/multiple matches — let them propagate.
    let results: TextEditResult[] | undefined;
    await mutatePageContent(pageId, collabToken, this.apiUrl, (liveDoc) => {
      const r = applyTextEdits(liveDoc, edits);
      results = r.results;
      return r.doc;
    });

    return {
      success: true,
      pageId,
      edits: results,
      message: "Text edits applied (node ids and formatting preserved).",
    };
  }

  /** Build the public share URL for a page. */
  private shareUrl(shareKey: string, slugId: string): string {
    return `${this.appUrl}/share/${shareKey}/p/${slugId}`;
  }

  /** Share a page publicly (idempotent) and return the public URL. */
  async sharePage(pageId: string, searchIndexing: boolean = true) {
    await this.ensureAuthenticated();
    const response = await this.client.post("/shares/create", {
      pageId,
      includeSubPages: false,
      searchIndexing,
    });
    const share = response.data?.data ?? response.data;
    const slugId = share.page?.slugId || (await this.getPageRaw(pageId)).slugId;
    return {
      shareId: share.id,
      key: share.key,
      pageId: share.pageId,
      publicUrl: this.shareUrl(share.key, slugId),
      searchIndexing: share.searchIndexing,
    };
  }

  /** List all public shares in the workspace with their URLs. */
  async listShares() {
    const shares = await this.paginateAll("/shares", {});
    return shares.map((s: any) => ({
      shareId: s.id,
      key: s.key,
      pageId: s.pageId,
      pageTitle: s.page?.title,
      publicUrl: s.page?.slugId ? this.shareUrl(s.key, s.page.slugId) : null,
      searchIndexing: s.searchIndexing,
      createdAt: s.createdAt,
    }));
  }

  /** Remove the public share of a page. */
  async unsharePage(pageId: string) {
    await this.ensureAuthenticated();
    const shares = await this.listShares();
    const share = shares.find((s: any) => s.pageId === pageId);
    if (!share) {
      throw new Error(`Page ${pageId} is not shared.`);
    }
    await this.client.post("/shares/delete", { shareId: share.shareId });
    return { success: true, removedShareId: share.shareId, pageId };
  }

  async search(query: string, spaceId?: string) {
    await this.ensureAuthenticated();
    const response = await this.client.post("/search", {
      query,
      spaceId,
    });

    // Normalize both response shapes: bare array and paginated { items: [...] }
    const data = response.data?.data;
    const items = Array.isArray(data) ? data : data?.items || [];
    const filteredItems = items.map((item: any) => filterSearchResult(item));

    return {
      items: filteredItems,
      success: response.data?.success || false,
    };
  }

  async movePage(
    pageId: string,
    parentPageId: string | null,
    position?: string,
  ) {
    await this.ensureAuthenticated();
    // Docmost requires position >= 5 chars.
    const validPosition = position || "a00000";

    return this.client
      .post("/pages/move", {
        pageId,
        parentPageId,
        position: validPosition,
      })
      .then((res) => res.data);
  }

  async deletePage(pageId: string) {
    await this.ensureAuthenticated();
    return this.client
      .post("/pages/delete", { pageId })
      .then((res) => res.data);
  }

  // --- Comment methods (ported from upstream PR #3 by Max Nikitin) ---

  /** List all comments on a page (cursor-paginated), content as markdown. */
  async listComments(pageId: string) {
    await this.ensureAuthenticated();
    let allComments: any[] = [];
    let cursor: string | null = null;

    do {
      const payload: Record<string, any> = { pageId, limit: 100 };
      if (cursor) payload.cursor = cursor;

      const response = await this.client.post("/comments", payload);
      const data = response.data.data || response.data;
      const items = data.items || [];
      allComments = allComments.concat(items);
      cursor = data.meta?.nextCursor || null;
    } while (cursor);

    return allComments.map((comment: any) => {
      const markdown = comment.content
        ? convertProseMirrorToMarkdown(comment.content)
        : "";
      return filterComment(comment, markdown);
    });
  }

  async getComment(commentId: string) {
    await this.ensureAuthenticated();
    const response = await this.client.post("/comments/info", { commentId });
    const comment = response.data.data || response.data;
    const markdown = comment.content
      ? convertProseMirrorToMarkdown(comment.content)
      : "";
    return {
      data: filterComment(comment, markdown),
      success: true,
    };
  }

  /** Create a page-level or inline comment; content is markdown. */
  async createComment(
    pageId: string,
    content: string,
    type: "page" | "inline" = "page",
    selection?: string,
    parentCommentId?: string,
  ) {
    await this.ensureAuthenticated();
    // Convert through the full Docmost schema (consistent with page paths)
    const jsonContent = await markdownToProseMirror(content);
    const payload: Record<string, any> = {
      pageId,
      content: JSON.stringify(jsonContent),
      type,
    };
    if (selection) payload.selection = selection;
    if (parentCommentId) payload.parentCommentId = parentCommentId;

    const response = await this.client.post("/comments/create", payload);
    const comment = response.data.data || response.data;
    const markdown = comment.content
      ? convertProseMirrorToMarkdown(comment.content)
      : content;
    return {
      data: filterComment(comment, markdown),
      success: true,
    };
  }

  async updateComment(commentId: string, content: string) {
    await this.ensureAuthenticated();
    const jsonContent = await markdownToProseMirror(content);
    await this.client.post("/comments/update", {
      commentId,
      content: JSON.stringify(jsonContent),
    });
    return {
      success: true,
      commentId,
      message: "Comment updated successfully.",
    };
  }

  async deleteComment(commentId: string) {
    await this.ensureAuthenticated();
    return this.client
      .post("/comments/delete", { commentId })
      .then((res) => res.data);
  }

  /**
   * Check for new comments across pages in a space (optionally scoped to a
   * subtree): pages updated after `since` are scanned and their comments
   * filtered by createdAt > since.
   */
  async checkNewComments(spaceId: string, since: string, parentPageId?: string) {
    await this.ensureAuthenticated();

    const sinceDate = new Date(since);

    // 1. Get all pages in the space
    const allPages = await this.paginateAll<any>("/pages/recent", { spaceId });

    // 2. If parentPageId specified, build the set of descendant page IDs (BFS)
    let allowedPageIds: Set<string> | null = null;
    if (parentPageId) {
      allowedPageIds = new Set<string>();
      const pageMap = new Map<string, any[]>();
      for (const page of allPages) {
        const pid = page.parentPageId || "__root__";
        if (!pageMap.has(pid)) pageMap.set(pid, []);
        pageMap.get(pid)!.push(page);
      }
      const queue = [parentPageId];
      allowedPageIds.add(parentPageId);
      while (queue.length > 0) {
        const current = queue.shift()!;
        const children = pageMap.get(current) || [];
        for (const child of children) {
          allowedPageIds.add(child.id);
          queue.push(child.id);
        }
      }
    }

    // 3. Keep pages in the requested scope. NOTE: do NOT pre-filter by
    // page.updatedAt — creating a comment does not bump it (verified on a
    // live server), so such a filter silently misses comments on pages
    // that were not otherwise edited.
    const pagesInScope = allPages.filter(
      (page: any) => !allowedPageIds || allowedPageIds.has(page.id),
    );

    // 4. Fetch comments for each page, keep ones created after since
    const results: any[] = [];
    for (const page of pagesInScope) {
      try {
        const comments = await this.listComments(page.id);
        const newComments = comments.filter(
          (c: any) => new Date(c.createdAt) > sinceDate,
        );
        if (newComments.length > 0) {
          results.push({
            pageId: page.id,
            pageTitle: page.title,
            comments: newComments,
          });
        }
      } catch (e: any) {
        // Skip pages with errors (e.g. deleted between calls)
      }
    }

    const totalNewComments = results.reduce(
      (sum, r) => sum + r.comments.length,
      0,
    );

    return {
      since,
      scope: parentPageId ? `subtree of ${parentPageId}` : `space ${spaceId}`,
      checkedPages: pagesInScope.length,
      pagesWithNewComments: results.length,
      totalNewComments,
      comments: results,
    };
  }

  async deletePages(pageIds: string[]) {
    await this.ensureAuthenticated();
    const promises = pageIds.map((id) =>
      this.client
        .post("/pages/delete", { pageId: id })
        .then(() => ({ id, success: true }))
        .catch((err: any) => ({ id, success: false, error: err.message })),
    );
    return Promise.all(promises);
  }

  // --- Image upload / embedding ---

  /** Map a file extension to a supported image MIME type (throws otherwise). */
  private imageMimeFromPath(filePath: string): string {
    const ext = extname(filePath).toLowerCase();
    const map: Record<string, string> = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".svg": "image/svg+xml",
    };
    const mime = map[ext];
    if (!mime) {
      throw new Error(
        `unsupported image type ${ext || "(none)"}; supported: png, jpg, jpeg, gif, webp, svg`,
      );
    }
    return mime;
  }

  /** Build a Docmost ProseMirror image node from an uploaded attachment. */
  private buildImageNode(
    att: { id: string; fileName: string; fileSize: number },
    align?: "left" | "center" | "right",
    alt?: string,
  ): any {
    // Clean file URL, matching Docmost's native behaviour. No cache-busting
    // query: the server serves the bare URL correctly, and replacement creates
    // a new attachment id (a new URL) which busts caches naturally.
    const src = `/api/files/${att.id}/${att.fileName}`;
    const node: any = {
      type: "image",
      attrs: {
        src,
        attachmentId: att.id,
        size: att.fileSize,
        align: align || "center",
        width: null,
      },
    };
    if (alt) node.attrs.alt = alt;
    return node;
  }

  /**
   * Upload a local image file as an attachment of a page and return the
   * attachment metadata plus a ready-to-insert ProseMirror image node.
   */
  async uploadImage(pageId: string, filePath: string) {
    await this.ensureAuthenticated();

    let fileBuffer: Buffer;
    try {
      fileBuffer = readFileSync(filePath);
    } catch (e: any) {
      throw new Error(`Cannot read image file at "${filePath}": ${e.message}`);
    }

    const mime = this.imageMimeFromPath(filePath);

    // Build a FRESH FormData for every send attempt. A FormData body is a
    // single-use stream that is CONSUMED on the first send, so it cannot be
    // replayed by this.client's response interceptor (replaying a consumed
    // stream fails with 'socket hang up'). Multipart re-auth is therefore done
    // here with bare axios and an explicit one-shot 401/403 retry that rebuilds
    // the body. Field order matters: text fields must precede the file part so
    // the server reads them; the server always generates a fresh attachment id.
    const buildForm = () => {
      const form = new FormData();
      form.append("pageId", pageId);
      form.append("file", fileBuffer, {
        filename: basename(filePath),
        contentType: mime,
      });
      return form;
    };

    const url = `${this.apiUrl}/files/upload`;
    let response;
    try {
      // Call buildForm() ONCE per attempt and reuse the instance for both
      // getHeaders() and the body so the Content-Type boundary matches the body.
      const form = buildForm();
      response = await axios.post(url, form, {
        headers: { ...form.getHeaders(), Authorization: `Bearer ${this.token}` },
      });
    } catch (error) {
      // On an expired-token auth error, re-login and retry exactly once with a
      // freshly-rebuilt FormData (the previous one was already consumed).
      if (
        axios.isAxiosError(error) &&
        (error.response?.status === 401 || error.response?.status === 403)
      ) {
        await this.login();
        const form2 = buildForm();
        response = await axios.post(url, form2, {
          headers: {
            ...form2.getHeaders(),
            Authorization: `Bearer ${this.token}`,
          },
        });
      } else if (axios.isAxiosError(error)) {
        throw new Error(
          `Image upload failed: ${error.response?.status} ${error.response?.statusText} - ${JSON.stringify(error.response?.data)}`,
        );
      } else {
        throw error;
      }
    }
    // The attachment may arrive bare or wrapped in a { data } envelope.
    const att = response.data?.data ?? response.data;
    if (!att?.id || !att?.fileName) {
      throw new Error(
        "Unexpected /files/upload response: " + JSON.stringify(response.data),
      );
    }

    return {
      attachmentId: att.id,
      fileName: att.fileName,
      fileSize: att.fileSize,
      src: `/api/files/${att.id}/${att.fileName}`,
      imageNode: this.buildImageNode(att),
    };
  }

  /**
   * Upload a local image and insert it into a page in one step.
   * By default the image is appended at the end. With replaceText, the first
   * top-level block whose text contains the string is replaced; with afterText,
   * the image is inserted right after the first matching block. All other
   * block ids are preserved (only one top-level block is added or swapped).
   */
  async insertImage(
    pageId: string,
    filePath: string,
    opts: {
      align?: "left" | "center" | "right";
      alt?: string;
      replaceText?: string;
      afterText?: string;
    } = {},
  ) {
    const up = await this.uploadImage(pageId, filePath);
    // Reuse the node from uploadImage (clean /api/files/<id>/<file> src), then
    // apply align/alt onto a shallow attrs copy.
    const node: any = { ...up.imageNode, attrs: { ...up.imageNode.attrs } };
    if (opts.align) node.attrs.align = opts.align;
    if (opts.alt) node.attrs.alt = opts.alt;

    const collabToken = await this.getCollabTokenWithReauth();

    // Recursively collect the plain text of a top-level block.
    const blockText = (n: any): string => {
      let out = "";
      if (n.type === "text") out += n.text || "";
      for (const child of n.content || []) out += blockText(child);
      return out;
    };

    // Insert into the LIVE synced document, not the debounced REST snapshot, so
    // concurrent edits/comments/images are preserved and parallel insert_image
    // calls (serialized by the per-page lock) each see the previous insertion.
    let placement: "replaced" | "after" | "appended" | undefined;
    await mutatePageContent(pageId, collabToken, this.apiUrl, (liveDoc) => {
      const doc =
        liveDoc && liveDoc.type === "doc"
          ? liveDoc
          : { type: "doc", content: [] };
      if (!Array.isArray(doc.content)) doc.content = [];

      if (opts.replaceText) {
        // Ambiguity guard (mirrors editPageText): count matching top-level
        // blocks first, so a non-unique fragment cannot silently replace the
        // wrong block (e.g. text that also appears inside a callout/table).
        const matches = doc.content.filter((b: any) =>
          blockText(b).includes(opts.replaceText!),
        );
        if (matches.length === 0) {
          throw new Error(`replaceText not found: "${opts.replaceText}"`);
        }
        if (matches.length > 1) {
          throw new Error(
            `replaceText "${opts.replaceText}" matches ${matches.length} blocks; use a longer unique fragment`,
          );
        }
        const idx = doc.content.findIndex((b: any) =>
          blockText(b).includes(opts.replaceText!),
        );
        doc.content.splice(idx, 1, node);
        placement = "replaced";
      } else if (opts.afterText) {
        // Ambiguity guard (mirrors editPageText): refuse a non-unique fragment.
        const matches = doc.content.filter((b: any) =>
          blockText(b).includes(opts.afterText!),
        );
        if (matches.length === 0) {
          throw new Error(`afterText not found: "${opts.afterText}"`);
        }
        if (matches.length > 1) {
          throw new Error(
            `afterText "${opts.afterText}" matches ${matches.length} blocks; use a longer unique fragment`,
          );
        }
        const idx = doc.content.findIndex((b: any) =>
          blockText(b).includes(opts.afterText!),
        );
        doc.content.splice(idx + 1, 0, node);
        placement = "after";
      } else {
        doc.content.push(node);
        placement = "appended";
      }

      return doc;
    });

    return {
      success: true,
      pageId,
      attachmentId: up.attachmentId,
      src: up.src,
      placement,
    };
  }

  /**
   * Replace an existing image in a page with a new file. Uploads the new file as
   * a brand-new attachment, which yields a fresh clean URL that both renders
   * correctly and busts browser caches (the URL changed). Finds every image node
   * whose attrs.attachmentId === oldAttachmentId (recursively, incl. nodes nested
   * in callouts/tables) and repoints its src/attachmentId/size, preserving
   * comments, alignment and alt. Operates on the live collab document so comments
   * and concurrent edits are preserved. Throws if no matching image is found.
   *
   * The OLD attachment is left in place as an unreferenced orphan: Docmost
   * exposes NO HTTP API to delete a single content attachment (verified against
   * the attachment controller/service and by probing the live API — deletion
   * happens only by cascade when the page, space or user is removed). This is the
   * same outcome as Docmost's own editor when an image is removed/replaced.
   * In-place byte overwrite is deliberately NOT used because some Docmost
   * versions corrupt the attachment (HTTP 500) when its bytes are overwritten.
   */
  async replaceImage(
    pageId: string,
    oldAttachmentId: string,
    filePath: string,
    opts: { align?: "left" | "center" | "right"; alt?: string } = {},
  ) {
    const collabToken = await this.getCollabTokenWithReauth();

    // STEP 1: read-only live check. Scan the live document for any image node
    // matching oldAttachmentId BEFORE uploading anything. A wrong/stale id would
    // otherwise leak an un-deletable orphan attachment (Docmost exposes no API
    // to delete a single content attachment) and then throw.
    let matchFound = false;
    const scan = (nodes: any[]) => {
      for (const node of nodes) {
        if (!node) continue;
        if (
          node.type === "image" &&
          node.attrs &&
          node.attrs.attachmentId === oldAttachmentId
        ) {
          matchFound = true;
        }
        if (Array.isArray(node.content)) scan(node.content);
      }
    };

    await mutatePageContent(pageId, collabToken, this.apiUrl, (liveDoc) => {
      matchFound = false; // reset per-transform (collab may retry the read).
      const doc =
        liveDoc && liveDoc.type === "doc"
          ? liveDoc
          : { type: "doc", content: [] };
      if (Array.isArray(doc.content)) scan(doc.content);
      return null; // read-only: never write on the check pass.
    });

    if (!matchFound) {
      throw new Error(
        `replace_image: no image with attachmentId "${oldAttachmentId}" found on page ${pageId}`,
      );
    }

    // STEP 2: a match exists — upload the new file as a FRESH attachment (new id,
    // new clean URL) and repoint every matching node in a second mutate pass.
    const up = await this.uploadImage(pageId, filePath);

    let replaced = 0;

    // Swap the source of one image node while preserving align/alt/title/geometry.
    const repoint = (node: any) => {
      node.attrs = {
        ...node.attrs,
        src: up.src,
        attachmentId: up.attachmentId,
        size: up.fileSize,
      };
      if (opts.align) node.attrs.align = opts.align;
      if (opts.alt !== undefined) node.attrs.alt = opts.alt;
      replaced++;
    };

    // Recursively repoint every image node (incl. ones nested in callouts/tables).
    const walk = (nodes: any[]) => {
      for (const node of nodes) {
        if (!node) continue;
        if (
          node.type === "image" &&
          node.attrs &&
          node.attrs.attachmentId === oldAttachmentId
        ) {
          repoint(node);
        }
        if (Array.isArray(node.content)) walk(node.content);
      }
    };

    await mutatePageContent(pageId, collabToken, this.apiUrl, (liveDoc) => {
      // Reset per-transform so collab retries recompute cleanly (no double-count).
      replaced = 0;
      const doc =
        liveDoc && liveDoc.type === "doc" ? liveDoc : { type: "doc", content: [] };
      if (!Array.isArray(doc.content)) doc.content = [];
      walk(doc.content);
      if (replaced === 0) return null; // no match -> skip the write entirely
      return doc;
    });

    if (replaced === 0) {
      throw new Error(
        `replace_image: no image with attachmentId "${oldAttachmentId}" found on page ${pageId}`,
      );
    }

    return {
      success: true,
      pageId,
      replaced,
      oldAttachmentId,
      newAttachmentId: up.attachmentId,
      src: up.src,
    };
  }
}
