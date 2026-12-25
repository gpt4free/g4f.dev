(function () {
  "use strict";
  document.addEventListener("click", async (event) => {
    const button = event.target.closest(".g4f-copy-code");
    if (!button) return;
    const code = button.closest(".g4f-code")?.querySelector("pre code");
    if (!code) {
      console.error("Cannot copy code: code block not found");
      return;
    }
    const label = button.lastChild;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
      await navigator.clipboard.writeText(code.textContent);
      label.textContent = "Copied";
    } catch (error) {
      console.error("Cannot copy code:", error);
      label.textContent = "Copy failed";
    }
    setTimeout(() => { label.textContent = "Copy"; }, 1400);
  });
})();
