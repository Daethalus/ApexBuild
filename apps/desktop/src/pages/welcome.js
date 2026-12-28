for (const id of ["local", "connect"]) {
  document.getElementById(id).addEventListener("click", () => window.apexDesktop.choose(id));
}
