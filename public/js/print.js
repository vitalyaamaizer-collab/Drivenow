document.addEventListener("DOMContentLoaded", () => {
  const button = document.getElementById("printContract");
  if (button) button.addEventListener("click", () => window.print());
});
