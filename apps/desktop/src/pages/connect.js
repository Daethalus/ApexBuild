const input = document.getElementById("url");
const error = document.getElementById("error");
const submit = document.getElementById("submit");

window.apexDesktop.servers().then(({ current, recent }) => {
  if (current) input.value = current;
  input.select();
  for (const origin of recent) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = origin;
    button.addEventListener("click", () => {
      input.value = origin;
      input.focus();
    });
    item.append(button);
    document.getElementById("recent").append(item);
  }
});

document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  error.textContent = "";
  submit.disabled = true;
  submit.textContent = "Connecting…";
  const result = await window.apexDesktop.connect(input.value);
  submit.disabled = false;
  submit.textContent = "Connect";
  if (!result.ok) error.textContent = result.error;
});

document.getElementById("cancel").addEventListener("click", () => window.apexDesktop.cancel());
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") window.apexDesktop.cancel();
});
