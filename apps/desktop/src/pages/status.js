const LABELS = {
  restart: "Restart",
  retry: "Retry",
  local: "Use this computer",
  connect: "Connect to another server",
  logs: "Open logs folder",
};

window.apexDesktop.status().then((status) => {
  document.getElementById("title").textContent = status.title;
  document.getElementById("message").textContent = status.message;
  const log = document.getElementById("log");
  log.textContent = status.log;
  log.hidden = !status.log;
  log.scrollTop = log.scrollHeight;
  for (const [index, name] of status.actions.entries()) {
    const button = document.createElement("button");
    button.textContent = LABELS[name];
    if (index === 0) button.className = "primary";
    button.addEventListener("click", () => window.apexDesktop.action(name));
    document.getElementById("actions").append(button);
  }
});
