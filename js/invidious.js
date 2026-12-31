import InvidiousClient, { normalizeInstanceUrl } from "./invidious-client.js";

/** Invidious tab: instance address (manual or from phone), search and playback through the canvas player. */
export default class InvidiousController {
  #app;
  #storage;
  #share;
  #player;
  #view;
  #client;
  // Grows with every list request, so a slow answer cannot replace a newer list.
  #listToken = 0;
  #showsSearch = false;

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
    this.#view.addEventListener("search-clear", () => void this.#showPopular());
    document.addEventListener("tab-change", (event) => {
      this.#syncRelayQr();
      if (event.detail.tab === "invidious" && !this.#showsSearch) void this.#showPopular();
    });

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
    void this.#showPopular();
    if (options.fromPhone) {
      document.dispatchEvent(new CustomEvent("request-tab", { detail: { tab: "invidious" } }));
    }
  }

  /** Shown while the search field is empty. An instance can turn this list off, so a failure only leaves the hint. */
  async #showPopular() {
    this.#showsSearch = false;
    const token = ++this.#listToken;
    if (!this.#client.isConfigured) return;
    this.#view.showResults({ loading: "Loading popular videos..." });
    let videos = [];
    try {
      ({ videos } = await this.#client.popularVideos());
    } catch (error) {
      console.warn("[Invidious] popular videos failed", error);
    }
    if (token === this.#listToken) this.#view.showResults({ videos, heading: "Popular" });
  }

  async #search(query) {
    const pastedId = query.match(this.#app.videoLinkRegex)?.[1] || this.#client.videoIdFromLink(query);
    if (pastedId) {
      this.#play(pastedId, "");
      return;
    }

    this.#showsSearch = true;
    const token = ++this.#listToken;
    this.#view.showResults({ loading: "Searching Invidious..." });
    try {
      const { videos } = await this.#client.searchVideos(query);
      if (token !== this.#listToken) return;
      this.#view.showResults({ videos, empty: "No results found." });
    } catch (error) {
      console.error("[Invidious] search failed", error);
      if (token !== this.#listToken) return;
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
      stream = await this.#client.getStream(videoId);
    } catch (error) {
      console.error("[Invidious] stream lookup failed", error);
      alert(`Cannot play this video: ${error.message}`);
      return;
    }

    // The stream link expires, so history keeps the watch URL, which also survives a change of instance.
    await this.#player.loadVideo(stream.qualities[0].sources[0].url, {
      qualities: stream.qualities,
      title: title || stream.title || `Video ${videoId}`,
      sourceType: "invidious",
      thumbnailUrl: this.#client.thumbnailUrl(videoId),
      historyId: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }
}
