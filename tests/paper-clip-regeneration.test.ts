import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mediaMocks = vi.hoisted(() => ({
  generateFalVideo: vi.fn(),
}));

vi.mock("@/lib/media", () => ({
  cropImageToAspect: vi.fn(async (buffer: Buffer) => buffer),
  extractVideoFrame: vi.fn(),
  generateFalAudio: vi.fn(),
  generateFalImage: vi.fn(),
  generateFalMaskedImageEdit: vi.fn(),
  generateFalMusic: vi.fn(),
  generateFalReferenceVideo: vi.fn(),
  generateFalSpeech: vi.fn(),
  generateFalVideo: mediaMocks.generateFalVideo,
  generateFalVoiceDesign: vi.fn(),
  prepareClipForExtension: vi.fn(),
  uploadToFalStorage: vi.fn(),
}));

const originalEnvironment = { ...process.env };
let dataRoot = "";

const SCENE_ID = "scene_regen";
const CLIP_IDS = ["clip_a", "clip_b", "clip_c"];

function generateClipRequest(projectId: string, clipId: string) {
  return new Request("http://127.0.0.1/api/paper/tools", {
    body: JSON.stringify({
      arguments: {
        clipId,
        projectId,
        prompt: "A second, better take of the middle shot.",
        sceneId: SCENE_ID,
        title: "Middle shot",
      },
      tool: "generate_clip",
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
}

function generatedVideo(url: string) {
  return {
    endpoint: "bytedance/seedance-2.0/text-to-video",
    ok: true as const,
    provider: "fal" as const,
    url,
  };
}

beforeEach(async () => {
  process.env = { ...originalEnvironment };
  dataRoot = await mkdtemp(path.join(os.tmpdir(), "video-fs-clip-regen-"));
  process.env.APP_MODE = "local";
  delete process.env.PAPER_MCP_TOKEN;
  process.env.VIDEO_FS_DATA_ROOT = dataRoot;
  vi.resetModules();
  vi.clearAllMocks();
  mediaMocks.generateFalVideo.mockReset();
  // saveRemoteMedia downloads the provider URL through global fetch; the
  // bytes name the URL so each stored take is distinguishable on disk.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) =>
      new Response(new TextEncoder().encode(`bytes:${String(url)}`), {
        headers: { "content-type": "video/mp4" },
        status: 200,
      }),
    ),
  );
});

afterEach(async () => {
  process.env = { ...originalEnvironment };
  vi.unstubAllGlobals();
  vi.resetModules();
  if (dataRoot) await rm(dataRoot, { force: true, recursive: true });
  dataRoot = "";
});

/** A scene holding three generated clips, recorded the way generate_clip
 * writes a first take. */
async function seedProject() {
  const {
    createProject,
    withJsonFrontmatter,
    writeWorkspaceBinaryFile,
    writeWorkspaceFile,
  } = await import("@/lib/workspace");
  const project = await createProject("Regeneration");
  await writeWorkspaceFile(
    project.id,
    "scenes/01-regen/scene.md",
    withJsonFrontmatter(
      { id: SCENE_ID, index: 1, references: [], status: "active", type: "scene" },
      "# Regen\n\nThree shots.",
    ),
  );
  for (const [position, clipId] of CLIP_IDS.entries()) {
    const localPath = `media/clips/${clipId}.v1.mp4`;
    const url = `https://media.example/${clipId}-v1.mp4`;
    await writeWorkspaceBinaryFile(
      project.id,
      localPath,
      Buffer.from(`bytes:${url}`),
    );
    await writeWorkspaceFile(
      project.id,
      `clips/${clipId}.md`,
      withJsonFrontmatter(
        {
          aspect_ratio: "16:9",
          asset_id: `asset_${clipId}`,
          duration_seconds: 5,
          end_trust: "unknown",
          extends_clip: null,
          from_keyframe: null,
          generated_seconds: 5,
          id: clipId,
          in_timeline: true,
          index: (position + 1) * 1000,
          local_path: localPath,
          scene: SCENE_ID,
          status: "active",
          to_keyframe: null,
          type: "clip",
          url,
          versions: [{ local_path: localPath, url, version: 1 }],
        },
        `# Shot ${position + 1}\n\n## Prompt\n\nFirst take.\n\n## Media\n\n${url}\n`,
      ),
    );
  }
  const { refreshTimeline } = await import("@/lib/workspace");
  await refreshTimeline(project.id);
  return project.id;
}

async function readClip(projectId: string, clipId: string) {
  const { parseJsonFrontmatter, readWorkspaceFile } = await import(
    "@/lib/workspace"
  );
  return parseJsonFrontmatter(
    await readWorkspaceFile(projectId, `clips/${clipId}.md`),
  ).meta;
}

async function readMediaBytes(projectId: string, localPath: string) {
  const { workspaceAbsolutePath } = await import("@/lib/workspace");
  return readFile(workspaceAbsolutePath(projectId, localPath), "utf8");
}

const FIRST_TAKE = {
  local_path: "media/clips/clip_b.v1.mp4",
  url: "https://media.example/clip_b-v1.mp4",
  version: 1,
};

describe("generate_clip regeneration of an existing clip", () => {
  it("adds a new take without moving the clip or losing the previous take", async () => {
    const projectId = await seedProject();
    mediaMocks.generateFalVideo.mockResolvedValueOnce(
      generatedVideo("https://media.example/clip_b-v2.mp4"),
    );
    const route = await import("@/app/api/paper/tools/route");

    const response = await route.POST(generateClipRequest(projectId, "clip_b"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.localPath).toBe("media/clips/clip_b.v2.mp4");

    const clip = await readClip(projectId, "clip_b");
    expect(clip.index).toBe(2000);
    expect(clip.scene).toBe(SCENE_ID);
    expect(clip.status).toBe("active");
    expect(clip.local_path).toBe("media/clips/clip_b.v2.mp4");
    expect(clip.url).toBe("https://media.example/clip_b-v2.mp4");
    expect(clip.versions).toEqual([
      FIRST_TAKE,
      {
        local_path: "media/clips/clip_b.v2.mp4",
        url: "https://media.example/clip_b-v2.mp4",
        version: 2,
      },
    ]);

    // The first take's bytes are untouched; the new take has its own file.
    expect(await readMediaBytes(projectId, "media/clips/clip_b.v1.mp4")).toBe(
      "bytes:https://media.example/clip_b-v1.mp4",
    );
    expect(await readMediaBytes(projectId, "media/clips/clip_b.v2.mp4")).toBe(
      "bytes:https://media.example/clip_b-v2.mp4",
    );

    const { readWorkspaceFile } = await import("@/lib/workspace");
    const timeline = JSON.parse(
      await readWorkspaceFile(projectId, "timeline.json"),
    ) as Array<{ clip_id: string; url: string | null }>;
    expect(timeline.map((item) => item.clip_id)).toEqual(CLIP_IDS);
    expect(timeline[1]?.url).toBe("https://media.example/clip_b-v2.mp4");
  });

  it("keeps the previous take active when the provider fails", async () => {
    const projectId = await seedProject();
    mediaMocks.generateFalVideo.mockResolvedValueOnce({
      endpoint: "bytedance/seedance-2.0/text-to-video",
      error: "provider boom",
      ok: false,
      provider: "fal",
      url: null,
    });
    const route = await import("@/app/api/paper/tools/route");

    const response = await route.POST(generateClipRequest(projectId, "clip_b"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe("provider boom");

    const clip = await readClip(projectId, "clip_b");
    expect(clip.index).toBe(2000);
    expect(clip.status).toBe("active");
    expect(clip.local_path).toBe(FIRST_TAKE.local_path);
    expect(clip.url).toBe(FIRST_TAKE.url);
    expect(clip.versions).toEqual([FIRST_TAKE]);
    expect(await readMediaBytes(projectId, FIRST_TAKE.local_path)).toBe(
      `bytes:${FIRST_TAKE.url}`,
    );

    const { parseJsonFrontmatter, readWorkspaceFile } = await import(
      "@/lib/workspace"
    );
    const operation = parseJsonFrontmatter(
      await readWorkspaceFile(
        projectId,
        "operations/op_asset_clip_b.operation.md",
      ),
    );
    expect(operation.meta.status).toBe("failed");
    const timeline = JSON.parse(
      await readWorkspaceFile(projectId, "timeline.json"),
    ) as Array<{ clip_id: string; url: string | null }>;
    expect(timeline.map((item) => item.clip_id)).toEqual(CLIP_IDS);
    expect(timeline[1]?.url).toBe(FIRST_TAKE.url);
  });

  it("keeps referencing the previous take while the provider is running", async () => {
    const projectId = await seedProject();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let finishGeneration!: (value: ReturnType<typeof generatedVideo>) => void;
    mediaMocks.generateFalVideo.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishGeneration = resolve;
          markStarted();
        }),
    );
    const route = await import("@/app/api/paper/tools/route");

    const pending = route.POST(generateClipRequest(projectId, "clip_b"));
    await started;

    const generating = await readClip(projectId, "clip_b");
    expect(generating.status).toBe("generating");
    expect(generating.index).toBe(2000);
    expect(generating.local_path).toBe(FIRST_TAKE.local_path);
    expect(generating.url).toBe(FIRST_TAKE.url);
    expect(generating.versions).toEqual([FIRST_TAKE]);

    finishGeneration(generatedVideo("https://media.example/clip_b-v2.mp4"));
    const response = await pending;
    expect(response.status).toBe(200);
    expect((await response.json()).ok).toBe(true);
    const settled = await readClip(projectId, "clip_b");
    expect(settled.url).toBe("https://media.example/clip_b-v2.mp4");
  });
});
