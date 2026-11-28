// Shared social menu for the landing page, chat welcome screen and footers.
const accounts = [
    { name: "X", handle: "@g4f_space", icon: "x", url: "https://x.com/g4f_space" },
    { name: "Facebook", handle: "G4F community", icon: "facebook", url: "https://www.facebook.com/groups/1489669470047458" },
    { name: "Instagram", handle: "@g4f.dev", icon: "instagram", url: "https://www.instagram.com/g4f.dev/" },
    { name: "GitHub", handle: "gpt4free/g4f.dev", icon: "github", url: "https://github.com/gpt4free/g4f.dev" },
];

const brandIcon = (name) => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "brand-icon");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `/dist/img/brand-icons.svg#${name}`);
    svg.append(use);
    return svg;
};

class SocialLinks extends HTMLElement {
    connectedCallback() {
        if (this.firstElementChild) return;

        const button = document.createElement("button");
        button.type = "button";
        button.className = "social-links__trigger";
        button.textContent = "Follow G4F";
        button.setAttribute("aria-expanded", "false");
        button.setAttribute("aria-haspopup", "true");

        const menu = document.createElement("div");
        menu.className = "social-links__menu";
        menu.hidden = true;
        const heading = document.createElement("span");
        heading.className = "social-links__heading";
        heading.textContent = "Find us online";
        menu.append(heading);

        for (const { name, handle, icon, url } of accounts) {
            const link = document.createElement("a");
            link.href = url;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.setAttribute("aria-label", `${name} (${handle}), opens in a new tab`);
            const badge = document.createElement("span");
            badge.className = "social-links__icon";
            badge.setAttribute("aria-hidden", "true");
            badge.append(brandIcon(icon));
            const label = document.createElement("span");
            label.className = "social-links__label";
            label.textContent = name;
            const detail = document.createElement("small");
            detail.textContent = handle;
            label.append(detail);
            link.append(badge, label);
            menu.append(link);
        }

        this.append(button, menu);
        const setOpen = (open) => {
            menu.hidden = !open;
            button.setAttribute("aria-expanded", String(open));
        };
        button.addEventListener("click", () => setOpen(menu.hidden));
        this.addEventListener("mouseenter", () => {
            if (matchMedia("(hover: hover)").matches) setOpen(true);
        });
        this.addEventListener("mouseleave", () => {
            if (!menu.contains(document.activeElement)) setOpen(false);
        });
        this.addEventListener("focusout", (event) => {
            if (!this.contains(event.relatedTarget) && !this.matches(":hover")) setOpen(false);
        });
        this.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                setOpen(false);
                button.focus();
            }
        });
        this.onOutsidePointerDown = (event) => {
            if (!this.contains(event.target)) setOpen(false);
        };
        document.addEventListener("pointerdown", this.onOutsidePointerDown);
    }

    disconnectedCallback() {
        if (this.onOutsidePointerDown) {
            document.removeEventListener("pointerdown", this.onOutsidePointerDown);
            this.onOutsidePointerDown = null;
        }
    }
}

customElements.define("social-links", SocialLinks);
