/**
 * Reads videos from the API of the user's own Invidious instance (https://docs.invidious.io/api/).
 *
 * The instance answers /api/v1 with CORS headers, and `local=true` makes it serve the video bytes itself, so no
 * CORS proxy is needed. The file with audio and video together ("formatStreams") is 360p; higher qualities pair a
 * video file with an audio file ("adaptiveFormats").
 *
 *   searchVideos(query) -> { videos: [{ id, title, durationText, thumbnailUrl, channelName, viewCountText }] }
 *   popularVideos() -> the same shape: newest videos of the channels the instance's users subscribe to
 *   getStream(videoId) -> { title, qualities: [{ id, label, sources: [{ url, audioUrl? }] }] }, lowest quality first,
 *     each with its sources in the order to try them
 */
const VIDEO_ID_PATTERN = /^[\w-]{11}$/;
// Video-only files (itags) per quality, best first. WebM (VP9) carries a seek index, while seeking in the MP4 files
// (H.264) reads through everything before the target: 1.4 MB against 53 MB in a 10 minute 720p video. 30 fps goes
// before 60 fps to spare the car's CPU. Vertical and unusually wide videos use the same itags.
const VIDEO_ITAGS = { 360: [243, 134], 480: [244, 135], 720: [247, 302, 136, 298], 1080: [248, 303, 137, 299] };
// Opus in WebM, then AAC in MP4.
const AUDIO_ITAGS = [251, 140];

/**
 * Instance address typed with or without https://; "" when it is not a web address. The path stays: a reverse proxy
 * can use it as an access key (https://invidious.example/<key>) for an instance that otherwise needs a login.
 */
export function normalizeInstanceUrl(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    return ["http:", "https:"].includes(url.protocol) ? `${url.origin}${url.pathname.replace(/\/+$/, "")}` : "";
  } catch {
    return "";
  }
}

export default class InvidiousClient {
  #instanceUrl;

  constructor({ instanceUrl }) {
    this.#instanceUrl = normalizeInstanceUrl(instanceUrl);
  }

  get isConfigured() {
    return Boolean(this.#instanceUrl);
  }

  /** Video id from a watch link of this instance, or "". */
  videoIdFromLink(link) {
    try {
      const url = new URL(link);
      const id = url.searchParams.get("v") || "";
      return url.origin === new URL(this.#instanceUrl).origin && VIDEO_ID_PATTERN.test(id) ? id : "";
    } catch {
      return "";
    }
  }

  thumbnailUrl(videoId) {
    return `${this.#instanceUrl}/vi/${videoId}/mqdefault.jpg`;
  }

  async searchVideos(query) {
    const params = { q: query, type: "video" };
    const region = /-([a-z]{2})$/i.exec(navigator.language || "")?.[1];
    if (region) params.region = region.toUpperCase();
    const items = await this.#get("search", params);
    return { videos: this.#toVideos(items) };
  }

  async popularVideos() {
    return { videos: this.#toVideos(await this.#get("popular", {})) };
  }

  async getStream(videoId) {
    if (!VIDEO_ID_PATTERN.test(String(videoId || ""))) throw new Error("Invalid video id.");
    const data = await this.#get(`videos/${videoId}`, { local: "true" });
    if (data?.liveNow) throw new Error("Live streams are not supported.");
    const qualities = this.#toQualities(data);
    if (!qualities.length) throw new Error(data?.error || "The instance returned no playable file.");
    return { title: String(data.title || ""), qualities };
  }

  #toQualities({ formatStreams, adaptiveFormats }) {
    const adaptive = (adaptiveFormats || []).filter((format) => format?.url);
    const byItag = (itag) => adaptive.filter((format) => Number(format.itag) === itag);
    const audio = pickAudio(AUDIO_ITAGS.flatMap(byItag));
    const muxed = (formatStreams || []).find((format) => format?.url && Number(format.itag) === 18);
    return Object.entries(VIDEO_ITAGS)
      .map(([id, itags]) => {
        const videos = audio ? itags.flatMap((itag) => byItag(itag).slice(0, 1)) : [];
        const sources = videos.map((video) => ({ url: this.#onInstance(video.url), audioUrl: this.#onInstance(audio.url) }));
        if (id === "360" && muxed) sources.unshift({ url: this.#onInstance(muxed.url) });
        return { id, label: `${id}p`, sources };
      })
      .filter((quality) => quality.sources.length);
  }

  async #get(endpoint, params) {
    let response;
    try {
      response = await fetch(`${this.#instanceUrl}/api/v1/${endpoint}?${new URLSearchParams(params)}`);
    } catch {
      throw new Error("Could not reach the Invidious instance. Check its address and that it is online.");
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || `The Invidious instance answered with HTTP ${response.status}.`);
    if (!data) throw new Error("This address did not answer like an Invidious API.");
    return data;
  }

  /**
   * Stream links are relative when the instance has no "domain" set, and start with http:// when it does not know
   * it runs behind HTTPS, so only their path is kept.
   */
  #onInstance(link) {
    const { pathname, search } = new URL(link, this.#instanceUrl);
    return `${this.#instanceUrl}${pathname}${search}`;
  }

  /** Search results also hold channels and playlists; "popular" entries have the type "shortVideo". */
  #toVideos(items) {
    return (Array.isArray(items) ? items : [])
      .filter((item) => ["video", "shortVideo"].includes(item?.type) && VIDEO_ID_PATTERN.test(String(item.videoId || "")))
      .map((item) => this.#normalize(item));
  }

  #normalize(item) {
    return {
      id: item.videoId,
      title: String(item.title || ""),
      durationText: formatDuration(item.lengthSeconds),
      thumbnailUrl: this.thumbnailUrl(item.videoId),
      channelName: String(item.author || ""),
      viewCountText: formatViews(item.viewCount),
    };
  }
}

/** The original language rather than a dub, and the plain mix rather than the one with compressed volume (drc). */
function pickAudio(formats) {
  const penalty = ({ url }) => {
    const tags = new URL(url, "https://instance.invalid").searchParams.get("xtags") || "";
    const dubbed = /acont=/.test(tags) && !/acont=original/.test(tags);
    return (dubbed ? 2 : 0) + (/drc=1/.test(tags) ? 1 : 0);
  };
  return [...formats].sort((a, b) => penalty(a) - penalty(b))[0];
}

function formatDuration(value) {
  const total = Number(value) || 0;
  if (total <= 0) return "";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

function formatViews(value) {
  const views = Number(value) || 0;
  return views > 0 ? `${new Intl.NumberFormat("en", { notation: "compact" }).format(views)} views` : "";
}
