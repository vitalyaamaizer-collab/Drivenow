// Delegated actions keep executable JavaScript out of HTML attributes.
(function () {
  function dispatch(event, eventType) {
    const element = event.target.closest && event.target.closest("[data-action]");
    if (!element) return;
    const configuredType = element.dataset.actionEvent || "click";
    if (configuredType !== eventType) return;
    const handler = window[element.dataset.action];
    if (typeof handler !== "function") return;
    let args;
    try { args = JSON.parse(element.dataset.actionArgs || "[]"); }
    catch { return; }
    if (element.dataset.actionValue === "value") args.push(event.target.value);
    if (element.dataset.actionValue === "checked") args.push(event.target.checked);
    if (eventType === "click") event.preventDefault();
    handler(...args);
  }
  document.addEventListener("click", event => dispatch(event, "click"));
  document.addEventListener("change", event => dispatch(event, "change"));
  document.addEventListener("error", event => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement)) return;
    if (image.dataset.imageFallback === "opacity") image.classList.add("image-fallback-opacity");
    if (image.dataset.imageFallback === "visibility") image.classList.add("image-fallback-hidden");
  }, true);
})();
