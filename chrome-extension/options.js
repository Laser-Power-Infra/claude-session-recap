const keyInput = document.getElementById("key");
const modelSelect = document.getElementById("model");
const statusEl = document.getElementById("status");

function say(text) {
  statusEl.textContent = text;
  setTimeout(() => {
    if (statusEl.textContent === text) statusEl.textContent = "";
  }, 3000);
}

chrome.storage.local.get(["apiKey", "model"]).then(({ apiKey, model }) => {
  if (apiKey) keyInput.value = apiKey;
  if (model) modelSelect.value = model;
});

document.getElementById("save").addEventListener("click", async () => {
  const apiKey = keyInput.value.trim();
  if (apiKey) await chrome.storage.local.set({ apiKey, model: modelSelect.value });
  else {
    await chrome.storage.local.remove("apiKey");
    await chrome.storage.local.set({ model: modelSelect.value });
  }
  say(apiKey ? "Saved." : "Saved. No API key is set.");
});

document.getElementById("clear").addEventListener("click", async () => {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith("recap:"));
  if (keys.length) await chrome.storage.local.remove(keys);
  say(`Cleared ${keys.length} saved recap${keys.length === 1 ? "" : "s"}.`);
});
