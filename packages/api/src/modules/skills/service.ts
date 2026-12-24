import type {
  AiSearchItemsRuntime,
  AiSearchRuntime,
  AiSearchRuntimeResult,
  GithubSubmitRuntime,
  SkillsUploadContentPayload,
  SkillsUploadScheduler,
} from "../../types";

import { buildAiSearchResult } from "../ai-search";
import type { AiSearchResult } from "../ai-search";
import { isCachedNumber, readThroughCache } from "../metrics/shared";
import { findSnapshotByContentHashes } from "../snapshots/repo";
import type { SearchSkillRow } from "../shared/search-skill";
import { toSearchSkillItem, toValidSearchSkillItem } from "../shared/search-skill";
import { normalizeDirectoryPath } from "../repos/directory-path";
import type {
  SkillKeywordSearchQueryFailure,
  SkillKeywordSearchQueryResult,
  SkillKeywordSearchShadowComparison,
  SkillKeywordSearchStrategyConfig,
  SkillKeywordSearchTelemetry,
} from "./search-strategy";
import { getSkillKeywordSearchStrategyConfig } from "./search-strategy";

interface SkillListRow {
  description: string;
  id: string;
  slug: string;
  syncTime: number;
  title: string;
}

interface AuthorRow {
  avatarUrl: string | null;
  bio: string | null;
  githubUrl: string;
  handle: string;
  isVerified: number;
  name: string | null;
  repoCount: number;
  skillCount: number;
  displayName?: string;
}

interface AuthorListPageRow {
  continueCursor: string;
  isDone: boolean;
  page: AuthorRow[];
}

interface AuthorCountRow {
  authorsCount: number;
  verifiedCount: number;
}

interface SkillPathRow {
  authorHandle: string;
  createdAt: number;
  description: string;
  downloadsAllTime: number;
  downloadsTrending: number;
  forkCount: number;
  id: string;
  isVerified: boolean;
  latestAuditScore?: number | null;
  latestSnapshotTotalBytes?: number | null;
  latestVersion: string | null;
  license: string | null;
  ownerAvatarUrl: string | null;
  primaryCategory: string | null;
  repoName: string;
  repoUrl: string | null;
  slug: string;
  stargazerCount: number;
  syncTime: number;
  title: string;
  updatedAt: number;
  viewsAllTime: number;
  tags?: string[];
}

interface SkillHistoryInfoRow {
  directoryPath: string;
  entryPath: string;
  id: string;
  latestDescription: string;
  latestName: string;
  latestVersion?: string | null;
}

interface SkillClaimContextRow {
  claimedUserId: string | null;
  repoOwnerHandle: string | null;
  skillId: string;
}

interface SubmitGithubRepoPublicInput {
  owner: string;
  repo: string;
  skillRootPath?: string;
  skillRootPaths?: string[];
}

interface SubmitGithubRepoPublicResult {
  reason?: string;
  skillsCount: number;
  status: "skipped" | "submitted";
  workflowId?: string;
}

const SHADOW_TOP_RESULT_LIMIT = 5;

const getSelectedSkillRootPathSet = (skillRootPaths?: string[]) =>
  new Set((skillRootPaths ?? []).map((path) => normalizeDirectoryPath(path)));

const filterSelectedPayloadSkills = (
  skills: SkillsUploadContentPayload["skills"],
  selectedSkillRootPaths: Set<string>,
) =>
  selectedSkillRootPaths.size > 0
    ? skills.filter((skill) =>
        selectedSkillRootPaths.has(normalizeDirectoryPath(skill.directoryPath)),
      )
    : skills;

const filterNewSkillsByContent = async (
  skills: SkillsUploadContentPayload["skills"],
  findSnapshotByContentHashesFn: typeof findSnapshotByContentHashes = findSnapshotByContentHashes,
): Promise<SkillsUploadContentPayload["skills"]> => {
  const filteredSkills = await Promise.all(
    skills.map(async (skill) => {
      if (skill.frontmatterHash && skill.skillContentHash) {
        const duplicate = await findSnapshotByContentHashesFn({
          frontmatterHash: skill.frontmatterHash,
          skillContentHash: skill.skillContentHash,
        });
        if (duplicate) {
          return null;
        }
      }
      return skill;
    }),
  );

  return filteredSkills.filter((skill): skill is NonNullable<typeof skill> => skill !== null);
};

interface SearchSkillsPageInput {
  authorHandle?: string;
  categories?: string[];
  cursor?: string;
  limit?: number;
  minAuditScore?: number;
  minScore?: number;
  repoName?: string;
  query?: string;
  rewriteQuery?: boolean;
  searchMode?: "keyword" | "semantic";
  sort?: "newest" | "updated" | "views" | "downloads-trending" | "downloads-all-time" | "stars";
  tags?: string[];
}

export interface SkillsServiceDeps {
  checkDuplicatedRepo: (input: {
    directoryPath?: string;
    repoName: string;
    repoOwner: string;
  }) => Promise<{ duplicated: boolean }>;
  checkReposExistingByOwner: (repoOwner: string) => Promise<boolean>;
  checkSkillExistingBySlug: (slug: string) => Promise<boolean>;
  countSkills: () => Promise<number>;
  countAuthors: () => Promise<AuthorCountRow>;
  findAuthorByHandle: (handle: string) => Promise<AuthorRow | null>;
  findSkillById: (id: string) => Promise<SkillPathRow | null>;
  findSkillClaimContextBySlug: (slug: string) => Promise<SkillClaimContextRow | null>;
  findSkillByPath: (input: {
    authorHandle: string;
    repoName?: string;
    skillSlug: string;
  }) => Promise<SkillPathRow | null>;
  claimSkillById: (input: { skillId: string; userId: string }) => Promise<void>;
  createSkill: (input: {
    canonicalSlug?: string | null;
    description: string;
    repoId: string;
    slug: string;
    syncTime: number;
    title: string;
    userId?: string | null;
    visibility?: "public" | "private";
  }) => Promise<string>;
  findSkillBySlug: (slug: string) => Promise<SkillPathRow | null>;
  listAuthors: (input?: {
    cursor?: string;
    limit?: number;
    sort?: "alphabetical" | "popular";
  }) => Promise<AuthorListPageRow>;
  listSkillsHistoryInfoByIds: (skillIds: string[]) => Promise<SkillHistoryInfoRow[]>;
  searchSkillsPageByFilters: (input?: SearchSkillsPageInput) => Promise<{
    continueCursor: string;
    isDone: boolean;
    page: SearchSkillRow[];
  }>;
  searchSkillsPageByFts: (input: SearchSkillsPageInput) => Promise<{
    continueCursor: string;
    isDone: boolean;
    page: SearchSkillRow[];
  } | null>;
  listReposPageBySyncTime: (input?: { cursor?: string; limit?: number }) => Promise<{
    continueCursor: string;
    isDone: boolean;
    repos: {
      nameWithOwner: string;
      repoName: string;
      repoOwner: string;
    }[];
  }>;
  listSkillsByUserId: (input: { userId: string; limit?: number }) => Promise<
    {
      authorHandle: string | null;
      createdAt: number;
      description: string;
      id: string;
      latestVersion: string | null;
      repoName: string | null;
      slug: string;
      title: string;
      updatedAt: number;
    }[]
  >;
  listSkillsPageBySyncTime: (input?: { cursor?: string; limit?: number }) => Promise<{
    continueCursor: string;
    isDone: boolean;
    page: SkillListRow[];
  }>;
  resolveSkillPathBySlug: (slug: string) => Promise<{
    authorHandle: string;
    repoName: string;
    skillSlug: string;
  } | null>;
}

const defaultDeps: SkillsServiceDeps = {
  checkDuplicatedRepo: async (input) => {
    const { checkDuplicatedRepo } = await import("./repo");
    return await checkDuplicatedRepo(input);
  },
  checkReposExistingByOwner: async (repoOwner) => {
    const { checkReposExistingByOwner } = await import("./repo");
    return await checkReposExistingByOwner(repoOwner);
  },
  checkSkillExistingBySlug: async (slug) => {
    const { checkSkillExistingBySlug } = await import("./repo");
    return await checkSkillExistingBySlug(slug);
  },
  countSkills: async () => {
    const { countSkills } = await import("./repo");
    return await countSkills();
  },
  countAuthors: async () => {
    const { countAuthors } = await import("./repo");
    return await countAuthors();
  },
  findAuthorByHandle: async (handle) => {
    const { findAuthorByHandle } = await import("./repo");
    return await findAuthorByHandle(handle);
  },
  findSkillById: async (id) => {
    const { findSkillById } = await import("./repo");
    return await findSkillById(id);
  },
  findSkillClaimContextBySlug: async (slug) => {
    const { findSkillClaimContextBySlug } = await import("./repo");
    return await findSkillClaimContextBySlug(slug);
  },
  findSkillByPath: async (input) => {
    const { findSkillByPath } = await import("./repo");
    return await findSkillByPath(input);
  },
  claimSkillById: async (input) => {
    const { claimSkillById } = await import("./repo");
    return await claimSkillById(input);
  },
  createSkill: async (input) => {
    const { createSkill } = await import("./repo");
    return await createSkill(input);
  },
  findSkillBySlug: async (slug) => {
    const { findSkillBySlug } = await import("./repo");
    return await findSkillBySlug(slug);
  },
  listAuthors: async (input?: {
    cursor?: string;
    limit?: number;
    sort?: "alphabetical" | "popular";
  }) => {
    const { listAuthors } = await import("./repo");
    return await listAuthors(input);
  },
  listSkillsHistoryInfoByIds: async (skillIds) => {
    const { listSkillsHistoryInfoByIds } = await import("./repo");
    return await listSkillsHistoryInfoByIds(skillIds);
  },
  searchSkillsPageByFilters: async (input) => {
    const { searchSkillsPageByFilters } = await import("./repo");
    return await searchSkillsPageByFilters(input);
  },
  searchSkillsPageByFts: async (input) => {
    const { searchSkillsPageByFts } = await import("./fts-search-repo");
    return await searchSkillsPageByFts(input);
  },
  listReposPageBySyncTime: async (input) => {
    const { listReposPageBySyncTime } = await import("./repo");
    return await listReposPageBySyncTime(input);
  },
  listSkillsByUserId: async (input) => {
    const { listSkillsByUserId } = await import("./repo");
    return await listSkillsByUserId(input);
  },
  listSkillsPageBySyncTime: async (input) => {
    const { listSkillsPageBySyncTime } = await import("./repo");
    return await listSkillsPageBySyncTime(input);
  },
  resolveSkillPathBySlug: async (slug) => {
    const { resolveSkillPathBySlug } = await import("./repo");
    return await resolveSkillPathBySlug(slug);
  },
};

const toAuthor = (row: AuthorRow) => ({
  avatarUrl: row.avatarUrl ?? undefined,
  bio: row.bio ?? undefined,
  githubUrl: row.githubUrl,
  handle: row.handle,
  isVerified: Boolean(row.isVerified),
  name: row.name ?? undefined,
  repoCount: row.repoCount,
  skillCount: row.skillCount,
});

const getTopResultOverlap = (
  authoritativeRows: { id: string }[],
  candidateRows: { id: string }[],
) => {
  const authoritativeIds = authoritativeRows.slice(0, SHADOW_TOP_RESULT_LIMIT).map((row) => row.id);
  const candidateIds = new Set(
    candidateRows.slice(0, SHADOW_TOP_RESULT_LIMIT).map((row) => row.id),
  );
  const sampleSize = Math.min(authoritativeIds.length, SHADOW_TOP_RESULT_LIMIT);
  if (sampleSize === 0) {
    return {
      topResultOverlap: 0,
      topResultSampleSize: 0,
    };
  }

  const overlapCount = authoritativeIds.filter((id) => candidateIds.has(id)).length;
  return {
    topResultOverlap: overlapCount / sampleSize,
    topResultSampleSize: sampleSize,
  };
};

const recordShadowComparison = async (
  telemetry: SkillKeywordSearchTelemetry | undefined,
  input: SkillKeywordSearchShadowComparison,
) => {
  try {
    await telemetry?.recordShadowComparison(input);
  } catch {
    // Telemetry must not affect search responses.
  }
};

const recordQueryFailure = async (
  telemetry: SkillKeywordSearchTelemetry | undefined,
  input: SkillKeywordSearchQueryFailure,
) => {
  try {
    await telemetry?.recordQueryFailure?.(input);
  } catch {
    // Telemetry must not affect search responses.
  }
};

const recordQueryResult = async (
  telemetry: SkillKeywordSearchTelemetry | undefined,
  input: SkillKeywordSearchQueryResult,
) => {
  try {
    await telemetry?.recordQueryResult?.(input);
  } catch {
    // Telemetry must not affect search responses.
  }
};

const buildKeywordSearchResultTelemetry = (
  input: SearchSkillsPageInput,
  fields: Omit<
    SkillKeywordSearchQueryResult,
    "categoryCount" | "hasCursor" | "query" | "searchMode" | "sort" | "tagCount"
  >,
): SkillKeywordSearchQueryResult => ({
  ...fields,
  categoryCount: input.categories?.length ?? 0,
  hasCursor: Boolean(input.cursor),
  query: input.query?.trim().slice(0, 128) ?? "",
  searchMode: input.searchMode ?? "unspecified",
  sort: input.sort ?? "default",
  tagCount: input.tags?.length ?? 0,
});

const observeShadowComparison = (
  telemetry: SkillKeywordSearchTelemetry | undefined,
  observation: Promise<unknown>,
) => {
  const guardedObservation = (async () => {
    try {
      await observation;
    } catch {
      // Shadow comparisons must not affect search responses.
    }
  })();

  if (telemetry?.waitUntil) {
    try {
      telemetry.waitUntil(guardedObservation);
      return;
    } catch {
      // Fall through to detached observation if the request context rejects it.
    }
  }

  void guardedObservation;
};

// count(*) on D1 scans every public row, so the total is cached in KV between requests.
export const PUBLIC_SKILLS_COUNT_CACHE_KEY = "skills:public-count:v1";
export const PUBLIC_AUTHORS_COUNT_CACHE_KEY = "skills:public-authors-count:v1";

const isAuthorCountRow = (value: unknown): value is AuthorCountRow =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as AuthorCountRow).authorsCount === "number" &&
  typeof (value as AuthorCountRow).verifiedCount === "number";

export const createSkillsService = (overrides: Partial<SkillsServiceDeps> = {}) => {
  const deps = {
    ...defaultDeps,
    ...overrides,
  };

  return {
    async checkDuplicated(input: { directoryPath?: string; repoName: string; repoOwner: string }) {
      return await deps.checkDuplicatedRepo(input);
    },

    async checkExisting(input: { slug: string }) {
      return await deps.checkSkillExistingBySlug(input.slug);
    },

    async checkExistingRepository(input: { repoOwner: string }) {
      return await deps.checkReposExistingByOwner(input.repoOwner);
    },

    async count(cache: KVNamespace | null = null) {
      return await readThroughCache(
        cache,
        PUBLIC_SKILLS_COUNT_CACHE_KEY,
        isCachedNumber,
        deps.countSkills,
      );
    },

    async countAuthors(cache: KVNamespace | null = null) {
      return await readThroughCache(
        cache,
        PUBLIC_AUTHORS_COUNT_CACHE_KEY,
        isAuthorCountRow,
        deps.countAuthors,
      );
    },

    async getAuthorByHandle(input: { handle: string }) {
      const row = await deps.findAuthorByHandle(input.handle);
      return row ? toAuthor(row) : null;
    },

    async claimAsAuthor(input: { githubHandle?: string | null; slug: string; userId: string }) {
      const githubHandle = input.githubHandle?.trim();
      if (!githubHandle) {
        throw new Error("Your account must be linked to GitHub before claiming.");
      }

      const skill = await deps.findSkillClaimContextBySlug(input.slug);
      if (!skill) {
        throw new Error("Skill not found.");
      }

      const ownerHandle = skill.repoOwnerHandle?.trim();
      if (!ownerHandle) {
        throw new Error("This skill cannot be claimed because no repo owner was found.");
      }

      if (ownerHandle.toLowerCase() !== githubHandle.toLowerCase()) {
        throw new Error("Your GitHub handle does not match this skill owner.");
      }

      if (skill.claimedUserId && skill.claimedUserId !== input.userId) {
        throw new Error("This skill has already been claimed by another account.");
      }

      if (skill.claimedUserId === input.userId) {
        return {
          alreadyClaimed: true,
          claimed: true,
        };
      }

      await deps.claimSkillById({
        skillId: skill.skillId,
        userId: input.userId,
      });

      return {
        alreadyClaimed: false,
        claimed: true,
      };
    },

    async getBasic(input: { slug: string }) {
      const row = await deps.findSkillBySlug(input.slug);
      if (!row) {
        return null;
      }

      return {
        description: row.description,
        title: row.title,
      };
    },

    async getByPath(input: { authorHandle: string; repoName?: string; skillSlug: string }) {
      const row = await deps.findSkillByPath(input);
      return row ? toSearchSkillItem(row) : null;
    },

    async listMine(input: { userId: string; limit?: number }) {
      const rows = await deps.listSkillsByUserId(input);
      return rows.map((row) => ({
        authorHandle: row.authorHandle ?? undefined,
        createdAt: row.createdAt,
        description: row.description,
        id: row.id,
        latestVersion: row.latestVersion ?? undefined,
        repoName: row.repoName ?? undefined,
        slug: row.slug,
        title: row.title,
        updatedAt: row.updatedAt,
      }));
    },

    async list(input?: { cursor?: string; limit?: number }) {
      const page = await deps.listSkillsPageBySyncTime(input);
      return {
        continueCursor: page.continueCursor,
        isDone: page.isDone,
        page: page.page,
      };
    },

    async listAuthors(input?: {
      cursor?: string;
      limit?: number;
      sort?: "alphabetical" | "popular";
    }) {
      const page = await deps.listAuthors(input);
      return {
        continueCursor: page.continueCursor,
        isDone: page.isDone,
        page: page.page.map(toAuthor),
      };
    },

    async getSkillsHistoryInfo(input: { skillIds: string[] }) {
      const rows = await deps.listSkillsHistoryInfoByIds(input.skillIds);
      return rows.map((row) => ({
        directoryPath: row.directoryPath,
        entryPath: row.entryPath,
        id: row.id,
        latestDescription: row.latestDescription,
        latestName: row.latestName,
        latestVersion: row.latestVersion ?? undefined,
      }));
    },

    async search(
      input: SearchSkillsPageInput,
      aiSearchRuntime?: AiSearchRuntime,
      keywordSearchConfig: SkillKeywordSearchStrategyConfig = getSkillKeywordSearchStrategyConfig(),
      keywordSearchTelemetry?: SkillKeywordSearchTelemetry,
    ): Promise<
      | { continueCursor: string; isDone: boolean; page: ReturnType<typeof toSearchSkillItem>[] }
      | AiSearchResult
    > {
      const browseSearch = async () => {
        const result = await deps.searchSkillsPageByFilters(input);
        return {
          ...result,
          page: result.page
            .map(toValidSearchSkillItem)
            .filter((item): item is ReturnType<typeof toSearchSkillItem> => item !== null),
        };
      };

      const keywordSearch = async () => {
        if (keywordSearchConfig.authoritativeEngine !== "fts5") {
          const startedAt = Date.now();
          const authoritativeResultPromise = browseSearch();
          const candidateResultPromise = keywordSearchConfig.shadowCompareFts5
            ? (async () => {
                try {
                  const result = await deps.searchSkillsPageByFts(input);
                  return { result, status: "fulfilled" as const };
                } catch {
                  return { status: "rejected" as const };
                }
              })()
            : null;
          const authoritativeResult = await authoritativeResultPromise;
          await recordQueryResult(
            keywordSearchTelemetry,
            buildKeywordSearchResultTelemetry(input, {
              engine: "like",
              fallbackApplied: false,
              isDone: authoritativeResult.isDone,
              latencyMs: Date.now() - startedAt,
              phase: "authoritative",
              rawResultCount: authoritativeResult.page.length,
              resultCount: authoritativeResult.page.length,
              strategy: keywordSearchConfig.strategy,
              validResultCount: authoritativeResult.page.length,
            }),
          );
          if (candidateResultPromise) {
            observeShadowComparison(
              keywordSearchTelemetry,
              (async () => {
                const candidateResult = await candidateResultPromise;
                if (candidateResult.status === "fulfilled") {
                  if (candidateResult.result) {
                    const candidatePage = candidateResult.result.page
                      .map(toValidSearchSkillItem)
                      .filter(
                        (item): item is ReturnType<typeof toSearchSkillItem> => item !== null,
                      );
                    const { topResultOverlap, topResultSampleSize } = getTopResultOverlap(
                      authoritativeResult.page,
                      candidatePage,
                    );
                    await recordShadowComparison(keywordSearchTelemetry, {
                      authoritativeEngine: "like",
                      authoritativeResultCount: authoritativeResult.page.length,
                      candidateEngine: "fts5",
                      candidateResultCount: candidatePage.length,
                      failed: false,
                      latencyMs: Date.now() - startedAt,
                      topResultOverlap,
                      topResultSampleSize,
                      zeroResultChanged:
                        (authoritativeResult.page.length === 0) !== (candidatePage.length === 0),
                    });
                  }
                  return;
                }

                await recordQueryFailure(keywordSearchTelemetry, {
                  engine: "fts5",
                  fallbackApplied: true,
                  latencyMs: Date.now() - startedAt,
                  phase: "shadow",
                  strategy: keywordSearchConfig.strategy,
                });
                await recordShadowComparison(keywordSearchTelemetry, {
                  authoritativeEngine: "like",
                  authoritativeResultCount: authoritativeResult.page.length,
                  candidateEngine: "fts5",
                  candidateResultCount: 0,
                  failed: true,
                  latencyMs: Date.now() - startedAt,
                  topResultOverlap: 0,
                  topResultSampleSize: 0,
                  zeroResultChanged: authoritativeResult.page.length > 0,
                });
              })(),
            );
          }

          return authoritativeResult;
        }

        const startedAt = Date.now();
        let result: Awaited<ReturnType<SkillsServiceDeps["searchSkillsPageByFts"]>>;
        try {
          result = await deps.searchSkillsPageByFts(input);
        } catch {
          await recordQueryFailure(keywordSearchTelemetry, {
            engine: "fts5",
            fallbackApplied: false,
            latencyMs: Date.now() - startedAt,
            phase: "authoritative",
            strategy: keywordSearchConfig.strategy,
          });
          throw new Error("FTS keyword search failed.");
        }

        if (!result) {
          const fallbackResult = await browseSearch();
          await recordQueryResult(
            keywordSearchTelemetry,
            buildKeywordSearchResultTelemetry(input, {
              engine: "fts5",
              fallbackApplied: true,
              isDone: fallbackResult.isDone,
              latencyMs: Date.now() - startedAt,
              phase: "fallback",
              rawResultCount: fallbackResult.page.length,
              resultCount: fallbackResult.page.length,
              strategy: keywordSearchConfig.strategy,
              validResultCount: fallbackResult.page.length,
            }),
          );
          return fallbackResult;
        }

        const page = result.page
          .map(toValidSearchSkillItem)
          .filter((item): item is ReturnType<typeof toSearchSkillItem> => item !== null);
        await recordQueryResult(
          keywordSearchTelemetry,
          buildKeywordSearchResultTelemetry(input, {
            engine: "fts5",
            fallbackApplied: false,
            isDone: result.isDone,
            latencyMs: Date.now() - startedAt,
            phase: "authoritative",
            rawResultCount: result.page.length,
            resultCount: page.length,
            strategy: keywordSearchConfig.strategy,
            validResultCount: page.length,
          }),
        );

        return {
          ...result,
          page,
        };
      };

      if (!input.query) {
        return await browseSearch();
      }

      if (input.searchMode === "keyword") {
        return await keywordSearch();
      }

      const runtime = aiSearchRuntime;
      if (!runtime) {
        throw new Error(
          "AI search runtime is unavailable. Configure the server AI search binding.",
        );
      }

      const raw = await runtime.search({
        query: input.query,
        rewriteQuery: input.rewriteQuery ?? true,
      });

      return await buildAiSearchResult({
        raw,
        resolveSkillById: async (id) => {
          const row = await deps.findSkillById(id);
          return row || null;
        },
        resolveSkillByPath: async (candidate) => {
          const row = await deps.findSkillByPath(candidate);
          return row || null;
        },
        resolveSkillBySlug: async (slug) => {
          const row = await deps.findSkillBySlug(slug);
          return row || null;
        },
      });
    },

    async listReposPage(input?: { cursor?: string; limit?: number }) {
      return await deps.listReposPageBySyncTime(input);
    },

    async resolvePathBySlug(input: { slug: string }) {
      return await deps.resolveSkillPathBySlug(input.slug);
    },
  };
};

export const skillsService = createSkillsService();

export async function checkDuplicatedRepository(input: {
  directoryPath?: string;
  repoName: string;
  repoOwner: string;
}) {
  return await skillsService.checkDuplicated(input);
}

export async function checkExistingSkill(input: { slug: string }) {
  return await skillsService.checkExisting(input);
}

export async function checkExistingRepository(input: { repoOwner: string }) {
  return await skillsService.checkExistingRepository(input);
}

export async function countSkillsPublic(cache: KVNamespace | null = null) {
  return await skillsService.count(cache);
}

export async function countAuthorsPublic(cache: KVNamespace | null = null) {
  return await skillsService.countAuthors(cache);
}

export async function getAuthorByHandle(input: { handle: string }) {
  return await skillsService.getAuthorByHandle(input);
}

export async function claimAsAuthor(input: {
  githubHandle?: string | null;
  slug: string;
  userId: string;
}) {
  return await skillsService.claimAsAuthor(input);
}

export async function getBasicSkill(input: { slug: string }) {
  return await skillsService.getBasic(input);
}

export async function getByPath(input: {
  authorHandle: string;
  repoName?: string;
  skillSlug: string;
}) {
  return await skillsService.getByPath(input);
}

export async function listAuthorsPublic(input?: {
  cursor?: string;
  limit?: number;
  sort?: "alphabetical" | "popular";
}) {
  return await skillsService.listAuthors(input);
}

export async function getSkillsHistoryInfo(input: { skillIds: string[] }) {
  return await skillsService.getSkillsHistoryInfo(input);
}

export async function searchSkills(
  input: SearchSkillsPageInput,
  aiSearchRuntime?: AiSearchRuntime,
  keywordSearchConfig?: SkillKeywordSearchStrategyConfig,
  keywordSearchTelemetry?: SkillKeywordSearchTelemetry,
) {
  return await skillsService.search(
    input,
    aiSearchRuntime,
    keywordSearchConfig,
    keywordSearchTelemetry,
  );
}

export async function aiSearch(
  input: { query: string; rewriteQuery?: boolean },
  aiSearchRuntime?: AiSearchRuntime,
): Promise<AiSearchRuntimeResult> {
  const runtime = aiSearchRuntime;
  if (!runtime) {
    throw new Error("AI search runtime is unavailable. Configure the server AI search binding.");
  }

  return await runtime.search({
    query: input.query,
    rewriteQuery: input.rewriteQuery,
  });
}

export async function listReposPage(input?: { cursor?: string; limit?: number }) {
  return await skillsService.listReposPage(input);
}

export async function listSkills(input?: { cursor?: string; limit?: number }) {
  return await skillsService.list(input);
}

export async function listMineSkills(input: { userId: string; limit?: number }) {
  return await skillsService.listMine(input);
}

export async function resolvePathBySlug(input: { slug: string }) {
  return await skillsService.resolvePathBySlug(input);
}

// Called when a skill is permanently deleted (no delete endpoint exists yet).
// When one is added, fetch skill.aiSearchItemId from the DB and pass it here.
export async function removeSkillFromAiSearch(
  input: { aiSearchItemId: string },
  aiSearchItems: AiSearchItemsRuntime,
): Promise<void> {
  await aiSearchItems.deleteItem(input.aiSearchItemId);
}

export async function uploadSkills(
  input: SkillsUploadContentPayload,
  scheduler?: SkillsUploadScheduler,
) {
  const activeScheduler = scheduler;
  if (!activeScheduler) {
    throw new Error("SkillsUploadScheduler is unavailable. Configure the server workflow binding.");
  }

  const scheduled = await activeScheduler.enqueue(input);
  return {
    ids: [] as string[],
    workId: scheduled.workId,
  };
}

export async function submitGithubRepoPublic(
  input: SubmitGithubRepoPublicInput,
  runtime: GithubSubmitRuntime,
  scheduler?: SkillsUploadScheduler,
  findSnapshotByContentHashesFn: typeof findSnapshotByContentHashes = findSnapshotByContentHashes,
): Promise<SubmitGithubRepoPublicResult> {
  const selectedSkillRootPaths = getSelectedSkillRootPathSet(input.skillRootPaths);
  const result = await runtime.buildPayload({
    owner: input.owner,
    repo: input.repo,
    skillRootPath: input.skillRootPath,
  });

  if (!result.payload) {
    return {
      reason: result.reason ?? "no-valid-skills",
      skillsCount: 0,
      status: "skipped",
    };
  }

  const selectedPayloadSkills = filterSelectedPayloadSkills(
    result.payload.skills,
    selectedSkillRootPaths,
  );

  if (selectedPayloadSkills.length === 0) {
    return {
      reason: selectedSkillRootPaths.size > 0 ? "no-selected-skills" : "no-valid-skills",
      skillsCount: 0,
      status: "skipped",
    };
  }

  const newSkills = await filterNewSkillsByContent(
    selectedPayloadSkills,
    findSnapshotByContentHashesFn,
  );

  if (newSkills.length === 0) {
    return {
      reason: "duplicate-content",
      skillsCount: 0,
      status: "skipped",
    };
  }

  const uploaded = await uploadSkills(
    {
      ...result.payload,
      skills: newSkills,
    },
    scheduler,
  );
  return {
    skillsCount: newSkills.length,
    status: "submitted",
    workflowId: uploaded.workId,
  };
}

export async function submitGithubPreparedPublic(
  input: SkillsUploadContentPayload,
  scheduler?: SkillsUploadScheduler,
  findSnapshotByContentHashesFn: typeof findSnapshotByContentHashes = findSnapshotByContentHashes,
): Promise<SubmitGithubRepoPublicResult> {
  if (input.skills.length === 0) {
    return {
      reason: "no-valid-skills",
      skillsCount: 0,
      status: "skipped",
    };
  }

  const newSkills = await filterNewSkillsByContent(input.skills, findSnapshotByContentHashesFn);

  if (newSkills.length === 0) {
    return {
      reason: "duplicate-content",
      skillsCount: 0,
      status: "skipped",
    };
  }

  const uploaded = await uploadSkills(
    {
      ...input,
      skills: newSkills,
    },
    scheduler,
  );

  return {
    skillsCount: newSkills.length,
    status: "submitted",
    workflowId: uploaded.workId,
  };
}
