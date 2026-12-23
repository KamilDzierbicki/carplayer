export default class SettingsController {
  #app;
  #storage;
  #jellyfinService = null;

  constructor(app, storage) {
    this.#app = app;
    this.#storage = storage;

    this.#bindPersistentEvents();
    this.#renderBuildTime();
  }

  setJellyfinService(jellyfinService) {
    this.#jellyfinService = jellyfinService;
  }

  openModal() {
    this.#app.openModal("settingsModal");
  }

  /** Shows when this page was built, so an old cached copy in the car is easy to spot. */
  #renderBuildTime() {
    const label = document.getElementById("buildTime");
    // No label: an older cached index.html. No valid date: not a Docker build, so "Development build" stays.
    const built = new Date(label?.dateTime);
    if (Number.isNaN(built.getTime())) return;
    label.textContent = `Build: ${built.toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}`;
  }

  #bindPersistentEvents() {
    const btnClearHistory = document.getElementById("btnClearHistory");
    if (btnClearHistory) {
      btnClearHistory.addEventListener("click", () => {
        if (confirm("Are you sure you want to clear all history and saved playback positions?")) {
          this.#storage.clearHistory();
        }
      });
    }
  }
}
