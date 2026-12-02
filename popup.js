const $ = (id) => document.getElementById(id);

chrome.storage.sync.get({ enabled: true, depth: 12, colorMode: 'auto' }, (s) => {
  $('enabled').checked = s.enabled;
  $('depth').value = s.depth;
  $('depthVal').textContent = s.depth;
  $('colorMode').value = s.colorMode;
});

$('enabled').addEventListener('change', (e) => {
  chrome.storage.sync.set({ enabled: e.target.checked });
});

$('depth').addEventListener('input', (e) => {
  const depth = parseInt(e.target.value, 10);
  $('depthVal').textContent = depth;
  chrome.storage.sync.set({ depth });
});

$('colorMode').addEventListener('change', (e) => {
  chrome.storage.sync.set({ colorMode: e.target.value });
});
