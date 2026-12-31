import InvidiousClient, { normalizeInstanceUrl } from "./invidious-client.js";

/** Invidious tab: instance address (manual or from phone), search and playback through the canvas player. */
export default class InvidiousController {
  #app;
  #storage;
  #share;
  #player;
  #view;
  #client;

  constructor({ app, storage, share, player }) {
    this.#app = app;
    this.#storage = storage;
    this.#share = share;
    this.#player = player;
    this.#view = document.getElementById("invidiousComponent");
    this.#client = new InvidiousClient(this.#storage.getInvidiousConfig());

    this.#share.registerMobileMode("invidiousshare", "mobileInvidiousModal");
    this.#share.registerPayloadHandler("invidious-config", (value) => this.#applyConfig(value, { fromPhone: true }));
    this.#bindEvents();
  }

  init() {
    this.#view?.setConfig(this.#storage.getInvidiousConfig());
    this.#view?.showResults({});
  }

  /** Plays a video by id, also from history entries saved as https://www.youtube.com/watch?v=ID. */
  play(videoId, title = "") {
    return this.#play(videoId, title);
  }

  #bindEvents() {
    if (!this.#view) return;

    this.#view.addEventListener("save-config", (event) => this.#applyConfig(event.detail));
    // Skips the native "search" event of <input type="search">, which bubbles here with no detail.
    this.#view.addEventListener("search", (event) => {
      if (event.detail?.query) void this.#search(event.detail.query);
    });
    this.#view.addEventListener("play-invidious", (event) => this.#play(event.detail.id, event.detail.title));
    this.#view.addEventListener("view-change", () => this.#syncRelayQr());
    document.addEventListener("tab-change", () => this.#syncRelayQr());

    document.getElementById("btnSendInvidiousConfig")?.addEventListener("click", async () => {
      const input = document.getElementById("mobileInvidiousInput");
      const instanceUrl = normalizeInstanceUrl(input?.value);
      if (!instanceUrl) {
        alert("Enter the address of your Invidious instance first.");
        return;
      }
      if (await this.#share.sendPayloadToCar({ type: "invidious-config", value: { instanceUrl } })) {
        this.#app.closeModal("mobileInvidiousModal");
        alert("Instance sent to the car.");
      }
    });
  }

  #syncRelayQr() {
    const active = document.getElementById("appDock")?.getAttribute("active") === "invidious";
    if (active && this.#view?.isSetupVisible && !this.#share.isPhoneRelayMode()) {
      void this.#share.showRelayQr(this.#view.qrContainer, "invidiousshare", 200);
    }
  }

  #applyConfig(rawConfig, options = {}) {
    const config = { instanceUrl: normalizeInstanceUrl(rawConfig?.instanceUrl) };
    if (!config.instanceUrl) {
      alert("Enter the address of your Invidious instance, for example https://invidious.example");
      return;
    }
    if (window.location.protocol === "https:" && config.instanceUrl.startsWith("http:")) {
      alert("The browser blocks plain HTTP here. Your Invidious instance needs an https:// address.");
      return;
    }

    this.#storage.saveInvidiousConfig(config);
    this.#client = new InvidiousClient(config);
    this.#view?.setConfig(config);
    if (options.fromPhone) {
      document.dispatchEvent(new CustomEvent("request-tab", { detail: { tab: "invidious" } }));
    }
  }

  async #search(query) {
    const pastedId = query.match(this.#app.videoLinkRegex)?.[1] || this.#client.videoIdFromLink(query);
    if (pastedId) {
      this.#play(pastedId, "");
      return;
    }

    this.#view.showResults({ loading: true });
    try {
      const { videos } = await this.#client.searchVideos(query);
      this.#view.showResults({ videos, empty: "No results found." });
    } catch (error) {
      console.error("[Invidious] search failed", error);
      this.#view.showResults({ error: `Search failed: ${error.message}` });
    }
  }

  async #play(videoId, title) {
    if (!this.#client.isConfigured) {
      alert("Set your Invidious instance first.");
      document.dispatchEvent(new CustomEvent("request-tab", { detail: { tab: "invidious" } }));
      return;
    }

    let stream;
    try {
      stream = await this.#client.getStreamUrl(videoId);
    } catch (error) {
      console.error("[Invidious] stream lookup failed", error);
      alert(`Cannot play this video: ${error.message}`);
      return;
    }

    // The stream link expires, so history keeps the watch URL, which also survives a change of instance.
    await this.#player.loadVideo(stream.url, {
      title: title || stream.title || `Video ${videoId}`,
      sourceType: "invidious",
      thumbnailUrl: this.#client.thumbnailUrl(videoId),
      historyId: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }
}
