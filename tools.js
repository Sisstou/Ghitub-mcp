import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const TOKEN = process.env.GITHUB_TOKEN;
const READ_ONLY = process.env.READ_ONLY === "true";

if (!TOKEN) {
  console.error("GITHUB_TOKEN manquant. Définissez la variable d'environnement.");
  process.exit(1);
}

async function gh(path, { method = "GET", body, query } = {}) {
  const url = new URL(`https://api.github.com${path}`);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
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
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

const wrap = (fn) => async (args) => {
  try {
    const data = await fn(args);
    const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
    return { content: [{ type: "text", text }] };
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: e.message }] };
  }
};

export const READ_ONLY_MODE = READ_ONLY;

export function createServer() {
  const server = new McpServer({ name: "github-mcp", version: "1.0.0" });
  const repo = { owner: z.string().describe("Propriétaire du dépôt"), repo: z.string().describe("Nom du dépôt") };

  server.registerTool("list_repos", {
    description: "Liste vos dépôts GitHub (les plus récemment modifiés d'abord)",
    inputSchema: { per_page: z.number().min(1).max(100).default(30) },
  }, wrap(async ({ per_page }) => {
    const r = await gh("/user/repos", { query: { per_page, sort: "updated" } });
    return r.map((x) => ({ full_name: x.full_name, private: x.private, default_branch: x.default_branch, description: x.description }));
  }));

  server.registerTool("get_file", {
    description: "Lit un fichier, ou liste le contenu d'un dossier (path vide = racine)",
    inputSchema: { ...repo, path: z.string().default(""), ref: z.string().optional().describe("Branche, tag ou SHA") },
  }, wrap(async ({ owner, repo, path, ref }) => {
    const r = await gh(`/repos/${owner}/${repo}/contents/${path}`, { query: { ref } });
    if (Array.isArray(r)) return r.map((x) => ({ name: x.name, type: x.type, path: x.path }));
    return Buffer.from(r.content, "base64").toString("utf8");
  }));

  server.registerTool("search_code", {
    description: "Cherche du code sur GitHub (syntaxe GitHub, ex: 'useState repo:owner/name')",
    inputSchema: { q: z.string() },
  }, wrap(async ({ q }) => {
    const r = await gh("/search/code", { query: { q, per_page: 20 } });
    return r.items.map((x) => ({ repo: x.repository.full_name, path: x.path, url: x.html_url }));
  }));

  server.registerTool("list_issues", {
    description: "Liste les issues d'un dépôt",
    inputSchema: { ...repo, state: z.enum(["open", "closed", "all"]).default("open") },
  }, wrap(async ({ owner, repo, state }) => {
    const r = await gh(`/repos/${owner}/${repo}/issues`, { query: { state, per_page: 30 } });
    return r.filter((x) => !x.pull_request).map((x) => ({ number: x.number, title: x.title, state: x.state, user: x.user.login, labels: x.labels.map((l) => l.name) }));
  }));

  server.registerTool("list_pulls", {
    description: "Liste les pull requests d'un dépôt",
    inputSchema: { ...repo, state: z.enum(["open", "closed", "all"]).default("open") },
  }, wrap(async ({ owner, repo, state }) => {
    const r = await gh(`/repos/${owner}/${repo}/pulls`, { query: { state, per_page: 30 } });
    return r.map((x) => ({ number: x.number, title: x.title, state: x.state, head: x.head.ref, base: x.base.ref, user: x.user.login }));
  }));

  if (!READ_ONLY) {
    server.registerTool("create_branch", {
      description: "Crée une branche à partir d'une autre branche",
      inputSchema: { ...repo, branch: z.string(), from: z.string().default("main") },
    }, wrap(async ({ owner, repo, branch, from }) => {
      const base = await gh(`/repos/${owner}/${repo}/git/ref/heads/${from}`);
      await gh(`/repos/${owner}/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha: base.object.sha } });
      return `Branche ${branch} créée depuis ${from}`;
    }));

    server.registerTool("put_file", {
      description: "Crée ou met à jour un fichier avec un commit (push direct sur la branche indiquée)",
      inputSchema: { ...repo, path: z.string(), content: z.string(), message: z.string().describe("Message du commit"), branch: z.string().default("main") },
    }, wrap(async ({ owner, repo, path, content, message, branch }) => {
      let sha;
      try {
        sha = (await gh(`/repos/${owner}/${repo}/contents/${path}`, { query: { ref: branch } })).sha;
      } catch (e) {
        if (!e.message.startsWith("GitHub 404")) throw e;
      }
      const r = await gh(`/repos/${owner}/${repo}/contents/${path}`, {
        method: "PUT",
        body: { message, branch, sha, content: Buffer.from(content, "utf8").toString("base64") },
      });
      return { commit: r.commit.sha, url: r.commit.html_url };
    }));

    server.registerTool("create_issue", {
      description: "Crée une issue",
      inputSchema: { ...repo, title: z.string(), body: z.string().optional(), labels: z.array(z.string()).optional() },
    }, wrap(async ({ owner, repo, ...body }) => {
      const r = await gh(`/repos/${owner}/${repo}/issues`, { method: "POST", body });
      return { number: r.number, url: r.html_url };
    }));

    server.registerTool("comment_issue", {
      description: "Ajoute un commentaire à une issue ou une pull request",
      inputSchema: { ...repo, number: z.number(), body: z.string() },
    }, wrap(async ({ owner, repo, number, body }) => {
      const r = await gh(`/repos/${owner}/${repo}/issues/${number}/comments`, { method: "POST", body: { body } });
      return { url: r.html_url };
    }));

    server.registerTool("create_pull", {
      description: "Ouvre une pull request",
      inputSchema: { ...repo, title: z.string(), head: z.string().describe("Branche source"), base: z.string().default("main"), body: z.string().optional() },
    }, wrap(async ({ owner, repo, ...body }) => {
      const r = await gh(`/repos/${owner}/${repo}/pulls`, { method: "POST", body });
      return { number: r.number, url: r.html_url };
    }));
  }
  return server;
}
