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
