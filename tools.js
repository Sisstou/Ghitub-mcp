import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const TOKEN = process.env.GITHUB_TOKEN?.trim();
const READ_ONLY =
  String(process.env.READ_ONLY ?? "false").trim().toLowerCase() === "true";

const MAX_FILE_BYTES = 1_000_000;
const MAX_PATH_LENGTH = 500;
const MAX_COMMIT_MESSAGE_LENGTH = 200;

if (!TOKEN) {
  console.error("GITHUB_TOKEN manquant. Définissez la variable d'environnement.");
  process.exit(1);
}

// الكتابة مسموحة فقط في هذا المستودع والفرع.
const WRITE_ALLOWLIST = Object.freeze({
  "Sisstou/sawt-ouled-bounar": Object.freeze([
    "development/community-platform",
  ]),
});

function normalizeAndValidatePath(path, { forWrite = false } = {}) {
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    path.length > MAX_PATH_LENGTH
  ) {
    throw new Error("Chemin invalide ou trop long.");
  }

  if (
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(path)
  ) {
    throw new Error("Chemin invalide.");
  }

  const segments = path.split("/");

  if (
    segments.some(
      (segment) =>
        !segment || segment === "." || segment === ".."
    )
  ) {
    throw new Error(
      "Chemin invalide : segments vides ou relatifs interdits."
    );
  }

  // حماية مجلد GitHub Actions وإعدادات المستودع.
  if (forWrite && segments[0].toLowerCase() === ".github") {
    throw new Error(
      "Écriture refusée dans le dossier protégé .github."
    );
  }

  return segments.map(encodeURIComponent).join("/");
}

export function assertWriteAllowed(owner, repo, branch, path) {
  const fullRepoName = `${owner}/${repo}`;
  const allowedBranches = WRITE_ALLOWLIST[fullRepoName];

  if (!allowedBranches || !allowedBranches.includes(branch)) {
    throw new Error(
      `Écriture refusée sur ${fullRepoName}@${branch} (hors liste autorisée).`
    );
  }

  return normalizeAndValidatePath(path, { forWrite: true });
}

function validateWritePayload(content, message) {
  if (typeof content !== "string") {
    throw new Error("Le contenu du fichier doit être du texte.");
  }

  const contentBytes = Buffer.byteLength(content, "utf8");

  if (contentBytes > MAX_FILE_BYTES) {
    throw new Error(
      `Fichier trop volumineux : maximum ${MAX_FILE_BYTES} octets.`
    );
  }

  if (
    typeof message !== "string" ||
    !message.trim() ||
    message.length > MAX_COMMIT_MESSAGE_LENGTH
  ) {
    throw new Error(
      `Message de commit obligatoire (maximum ${MAX_COMMIT_MESSAGE_LENGTH} caractères).`
    );
  }
}

// تسجيل العمليات دون تسجيل Token أو محتوى الملفات.
function auditWrite(event, details) {
  console.info(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      event,
      ...details,
    })
  );
}

function apiPath(owner, repo, path) {
  const encodedPath = path ? `/${path}` : "";

  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${encodedPath}`;
}

async function gh(path, { method = "GET", body, query } = {}) {
  const url = new URL(`https://api.github.com${path}`);

  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "github-mcp",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    const errorBody = (await response.text()).slice(0, 2000);

    throw new Error(
      `GitHub ${response.status}: ${errorBody}`
    );
  }

  return response.status === 204 ? null : response.json();
}

const wrap = (fn) => async (args) => {
  try {
    const data = await fn(args);

    const output =
      typeof data === "string"
        ? data
        : JSON.stringify(data, null, 2);

    return {
      content: [{ type: "text", text: output }],
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text:
            error instanceof Error
              ? error.message
              : "Erreur inconnue.",
        },
      ],
    };
  }
};

export const READ_ONLY_MODE = READ_ONLY;

export function createServer() {
  const server = new McpServer({
    name: "github-mcp",
    version: "1.2.0",
  });

  const repo = {
    owner: z.string().min(1).max(100).describe("Propriétaire du dépôt"),
    repo: z.string().min(1).max(100).describe("Nom du dépôt"),
  };

  // 1. عرض المستودعات.
  server.registerTool(
    "list_repos",
    {
      description:
        "Liste vos dépôts GitHub (les plus récemment modifiés d'abord)",
      inputSchema: {
        per_page: z.number().int().min(1).max(100).default(30),
      },
    },
    wrap(async ({ per_page }) => {
      const result = await gh("/user/repos", {
        query: { per_page, sort: "updated" },
      });

      return result.map((item) => ({
        full_name: item.full_name,
        private: item.private,
        default_branch: item.default_branch,
        description: item.description,
      }));
    })
  );

  // 2. قراءة الملفات والمجلدات.
  server.registerTool(
    "get_file",
    {
      description:
        "Lit un fichier, ou liste le contenu d'un dossier (path vide = racine)",
      inputSchema: {
        ...repo,
        path: z.string().default(""),
        ref: z.string().optional().describe("Branche, tag ou SHA"),
      },
    },
    wrap(async ({ owner, repo, path, ref }) => {
      const safePath =
        path === "" ? "" : normalizeAndValidatePath(path);

      const result = await gh(
        apiPath(owner, repo, safePath),
        { query: { ref } }
      );

      if (Array.isArray(result)) {
        return result.map((item) => ({
          name: item.name,
          type: item.type,
          path: item.path,
        }));
      }

      if (
        result.encoding !== "base64" ||
        typeof result.content !== "string"
      ) {
        throw new Error(
          "Le contenu retourné par GitHub n'est pas disponible en base64."
        );
      }

      return Buffer.from(result.content, "base64").toString("utf8");
    })
  );

  // 3. البحث في الأكواد.
  server.registerTool(
    "search_code",
    {
      description:
        "Cherche du code sur GitHub (syntaxe GitHub, ex: 'useState repo:owner/name')",
      inputSchema: {
        q: z.string().min(1).max(500),
      },
    },
    wrap(async ({ q }) => {
      const result = await gh("/search/code", {
        query: { q, per_page: 20 },
      });

      return result.items.map((item) => ({
        repo: item.repository.full_name,
        path: item.path,
        url: item.html_url,
      }));
    })
  );

  // 4. عرض المشكلات.
  server.registerTool(
    "list_issues",
    {
      description: "Liste les issues d'un dépôt",
      inputSchema: {
        ...repo,
        state: z
          .enum(["open", "closed", "all"])
          .default("open"),
      },
    },
    wrap(async ({ owner, repo, state }) => {
      const result = await gh(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
        {
          query: { state, per_page: 30 },
        }
      );

      return result
        .filter((item) => !item.pull_request)
        .map((item) => ({
          number: item.number,
          title: item.title,
          state: item.state,
          user: item.user.login,
          labels: item.labels.map((label) => label.name),
        }));
    })
  );

  // 5. عرض طلبات الدمج.
  server.registerTool(
    "list_pulls",
    {
      description: "Liste les pull requests d'un dépôt",
      inputSchema: {
        ...repo,
        state: z
          .enum(["open", "closed", "all"])
          .default("open"),
      },
    },
    wrap(async ({ owner, repo, state }) => {
      const result = await gh(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
        {
          query: { state, per_page: 30 },
        }
      );

      return result.map((item) => ({
        number: item.number,
        title: item.title,
        state: item.state,
        head: item.head.ref,
        base: item.base.ref,
        user: item.user.login,
      }));
    })
  );

  // 6. الكتابة: متاحة فقط إذا لم يكن وضع القراءة فقط مفعلاً.
  if (!READ_ONLY) {
    server.registerTool(
      "put_file",
      {
        description:
          "Crée ou met à jour un fichier uniquement dans Sisstou/sawt-ouled-bounar@development/community-platform. main et .github sont interdits.",
        inputSchema: {
          ...repo,
          path: z.string().min(1).max(MAX_PATH_LENGTH),
          content: z.string(),
          message: z
            .string()
            .min(1)
            .max(MAX_COMMIT_MESSAGE_LENGTH),
          branch: z
            .string()
            .min(1)
            .describe("Branche cible obligatoire"),
        },
      },
      wrap(
        async ({
          owner,
          repo,
          path,
          content,
          message,
          branch,
        }) => {
          // التحقق من الصلاحيات والمسار قبل أي كتابة.
          const safePath = assertWriteAllowed(
            owner,
            repo,
            branch,
            path
          );

          validateWritePayload(content, message);

          const endpoint = apiPath(
            owner,
            repo,
            safePath
          );

          const auditDetails = {
            repository: `${owner}/${repo}`,
            branch,
            path,
          };

          try {
            let sha;

            try {
              const existing = await gh(endpoint, {
                query: { ref: branch },
              });

              sha = existing.sha;
            } catch (error) {
              // فقط 404 يسمح بإنشاء ملف جديد.
              if (
                !(error instanceof Error) ||
                !error.message.startsWith("GitHub 404:")
              ) {
                throw error;
              }
            }

            const result = await gh(endpoint, {
              method: "PUT",
              body: {
                message: message.trim(),
                branch,
                ...(sha ? { sha } : {}),
                content: Buffer.from(
                  content,
                  "utf8"
                ).toString("base64"),
              },
            });

            auditWrite(
              "github_file_write_success",
              {
                ...auditDetails,
                commit: result.commit.sha,
                url: result.commit.html_url,
              }
            );

            return {
              commit: result.commit.sha,
              url: result.commit.html_url,
            };
          } catch (error) {
            auditWrite(
              "github_file_write_failure",
              {
                ...auditDetails,
                error:
                  error instanceof Error
                    ? error.message
                    : "Erreur inconnue.",
              }
            );

            throw error;
          }
        }
      )
    );
  }

  return server;
}