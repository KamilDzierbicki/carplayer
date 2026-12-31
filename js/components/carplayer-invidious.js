import VideoTileRenderer from "../video-tile-renderer.js";

/**
 * <carplayer-invidious> - Invidious tab: instance setup card or search + results.
 *
 * Methods: setConfig({instanceUrl}), showResults(state)
 * Events: 'save-config' {instanceUrl}, 'search' {query}, 'search-clear' (search field emptied),
 *         'play-invidious' {id, title}, 'edit-config'
 */
export default class CarplayerInvidious extends HTMLElement {
  #rendered = false;
  #configured = false;

  connectedCallback() {
    if (this.#rendered) return;
    this.#rendered = true;

    this.innerHTML = `
      <div class="tab-view">
        <div class="tab-view__setup hidden" data-role="setup">
          <carplayer-setup-card heading="Connect Invidious" icon="invidious"
            note="Search and videos come from your own Invidious instance."
            phone-step='Paste the instance address and tap "Send to Car".'>
            <label class="field-label">Instance address
              <carplayer-clearable-input data-field="instanceUrl" type="url" placeholder="https://invidious.example" class="field field--url"></carplayer-clearable-input>
            </label>
            <div class="button-row">
              <button class="btn btn--primary" data-action="save" type="button">Save instance</button>
              <button class="btn btn--ghost hidden" data-action="cancel" type="button">Cancel</button>
            </div>
            <ul class="setup-facts">
              <li>The instance needs an https:// address and its API turned on.</li>
              <li>If it is behind a login, use an address with an access key: <b>https://invidious.example/key</b>.</li>
              <li>Videos go through the instance, so it must allow video proxying.</li>
              <li>Videos play in the best quality the instance offers as one file, usually 360p.</li>
            </ul>
          </carplayer-setup-card>
        </div>

        <div class="tab-view__main hidden" data-role="main">
          <div class="tab-toolbar">
            <form class="tab-search" data-role="search-form" autocomplete="on">
              <span class="icon icon--sm icon-mask icon-mask--search" aria-hidden="true"></span>
              <input class="tab-search__input" name="invidious_query" type="search" placeholder="Search Invidious or paste a video link" />
              <button class="btn btn--primary btn--compact" type="submit">Search</button>
            </form>
            <button class="icon-btn" data-action="edit" type="button" title="Instance settings" aria-label="Instance settings">
              <span class="icon icon--md icon-mask icon-mask--settings" aria-hidden="true"></span>
            </button>
          </div>
          <h2 class="video-grid__heading hidden" data-role="heading"></h2>
          <div class="video-grid" data-role="results"></div>
        </div>
      </div>
    `;

    this.querySelector('[data-action="save"]').addEventListener("click", () => {
      this.dispatchEvent(new CustomEvent("save-config", { detail: this.#readForm() }));
    });
    this.querySelector('[data-action="cancel"]').addEventListener("click", () => this.#showSetup(false));
    this.querySelector('[data-action="edit"]').addEventListener("click", () => {
      this.dispatchEvent(new CustomEvent("edit-config"));
      this.#showSetup(true);
    });
    this.querySelector('[data-role="search-form"]').addEventListener("submit", (event) => {
      event.preventDefault();
      const query = event.target.elements.invidious_query.value.trim();
      this.dispatchEvent(query ? new CustomEvent("search", { detail: { query } }) : new CustomEvent("search-clear"));
    });
    this.querySelector('[name="invidious_query"]').addEventListener("input", (event) => {
      if (!event.target.value) this.dispatchEvent(new CustomEvent("search-clear"));
    });
    this.querySelector('[data-role="results"]').addEventListener("click", (event) => {
      const tile = event.target.closest('[data-play-type="invidious"]');
      if (!tile) return;
      this.dispatchEvent(new CustomEvent("play-invidious", {
        detail: { id: tile.dataset.videoId, title: decodeURIComponent(tile.dataset.videoTitle || "") },
      }));
    });
  }

  get qrContainer() {
    return this.querySelector("carplayer-setup-card")?.qrContainer || null;
  }

  get isSetupVisible() {
    return !this.querySelector('[data-role="setup"]').classList.contains("hidden");
  }

  setConfig(config) {
    this.#configured = Boolean(config.instanceUrl);
    this.querySelectorAll("[data-field]").forEach((input) => {
      input.value = config[input.dataset.field] || "";
    });
    this.#showSetup(!this.#configured);
  }

  /** @param {{loading?: string, heading?: string, error?: string, videos?: Array, empty?: string}} state */
  showResults({ loading = "", heading = "", error = "", videos = [], empty = "" }) {
    const container = this.querySelector('[data-role="results"]');
    const headingElement = this.querySelector('[data-role="heading"]');
    headingElement.textContent = heading;
    headingElement.classList.toggle("hidden", !heading || !videos.length);
    if (loading) {
      container.innerHTML = '<div class="text-empty-state"><div class="loader loader-inline is-visible"></div><div class="loader-text"></div></div>';
      container.querySelector(".loader-text").textContent = loading;
      return;
    }
    if (error || !videos.length) {
      container.innerHTML = "";
      const message = document.createElement("div");
      message.className = error ? "text-error-state" : "text-empty-state";
      message.textContent = error || empty || "Search for a video to start.";
      container.appendChild(message);
      return;
    }
    container.replaceChildren(...videos.map((video) => VideoTileRenderer.createInvidiousSearchTile(video)));
  }

  #showSetup(visible) {
    this.querySelector('[data-role="setup"]').classList.toggle("hidden", !visible);
    this.querySelector('[data-role="main"]').classList.toggle("hidden", visible);
    this.querySelector('[data-action="cancel"]').classList.toggle("hidden", !this.#configured);
    this.dispatchEvent(new CustomEvent("view-change", { detail: { setup: visible } }));
  }

  #readForm() {
    const config = {};
    this.querySelectorAll("[data-field]").forEach((input) => {
      config[input.dataset.field] = input.value.trim();
    });
    return config;
  }
}

customElements.define("carplayer-invidious", CarplayerInvidious);
