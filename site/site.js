const button = document.getElementById('copy');
const command = document.getElementById('command');

button.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(command.textContent);
    button.textContent = 'Copied';
    setTimeout(() => {
      button.textContent = 'Copy';
    }, 2000);
  } catch {
    // Clipboard refused: select the command so it can be copied by hand.
    getSelection().selectAllChildren(command);
  }
});

// Right after a deploy the host can answer an error for a picture, and keep it cached for minutes.
// Ask again under another address, up to three times.
for (const img of document.querySelectorAll('img')) {
  let tries = 0;
  const retry = () => {
    if (tries === 3) return;
    tries += 1;
    setTimeout(() => {
      for (const source of img.parentElement.querySelectorAll('source')) {
        source.srcset = `${source.srcset.split('?')[0]}?${Date.now()}`;
      }
      img.src = `${img.src.split('?')[0]}?${Date.now()}`;
    }, tries * 700);
  };
  img.addEventListener('error', retry);
  if (img.currentSrc && img.complete && !img.naturalWidth) retry();
}
