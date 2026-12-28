// Progressive enhancement: copy buttons for fix hints. Everything works without this file.
for (const box of document.querySelectorAll(".fix:not(.noclip)")) {
  if (!navigator.clipboard) break;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "Copy";
  btn.addEventListener("click", async () => {
    await navigator.clipboard.writeText(box.querySelector("code").textContent);
    btn.textContent = "Copied";
  });
  box.append(btn);
}
