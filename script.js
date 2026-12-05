// ---------------------------------------------------------------------------
// Water background (Unicorn Studio): desktop only. The library is only
// downloaded when it will actually run, so phones never fetch it.
// ---------------------------------------------------------------------------
(function () {
  const ids = ["gravityCoding", "aboutWaterEffect", "achievementsWaterEffect", "vehiclesWaterEffect",
    "sponsorsWaterEffect", "teamWaterEffect", "galleryWaterEffect", "contactWaterEffect"];
  const id = ids.find((x) => document.getElementById(x));
  const saveData = navigator.connection && navigator.connection.saveData;
  if (!id || window.innerWidth <= 900 || saveData) return;

  const start = () => {
    const s = document.createElement("script");
    s.src = "https://cdn.unicorn.studio/v1.3.2/unicornStudio.umd.js";
    s.async = true;
    s.onload = () => {
      if (typeof UnicornStudio === "undefined") return;
      UnicornStudio.addScene({
        elementId: id,
        fps: 60,
        scale: 1,
        dpi: 1,
        lazyLoad: false,
        filePath: id === "gravityCoding" ? "./WaterEffect/effect.json?v=22" : "./WaterEffect/effect-no-text.json?v=22",
        interactivity: { mouse: { disableMobile: true } },
      }).catch((err) => console.warn("Water effect unavailable:", err));
    };
    document.head.appendChild(s);
  };
  // Home page shows the effect as its hero, so start right away; elsewhere let the content load first.
  if (id === "gravityCoding") start();
  else if ("requestIdleCallback" in window) requestIdleCallback(start, { timeout: 1500 });
  else window.addEventListener("load", start);
})();

// ---------------------------------------------------------------------------
// Gentle fade-up as content scrolls into view (replaces GSAP, ~110 KB saved).
// Content is visible by default; the effect only applies once JS is running.
// ---------------------------------------------------------------------------
(function () {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce || !("IntersectionObserver" in window)) return;
  const els = document.querySelectorAll(".card-custom, .ab-dept, .ab-stat, .ac-item, .sp-cell, .info-box, .gl-section");
  if (!els.length) return;
  document.documentElement.classList.add("js-reveal");
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (e.isIntersecting) {
        e.target.classList.add("is-revealed");
        io.unobserve(e.target);
      }
    });
  }, { rootMargin: "0px 0px -5% 0px" });
  els.forEach((el) => io.observe(el));
})();

// Solid nav background once the page is scrolled
(function () {
  const nav = document.querySelector("nav");
  if (!nav) return;
  const update = () => nav.classList.toggle("nav-scrolled", window.scrollY > 8);
  update();
  window.addEventListener("scroll", update, { passive: true });
})();

// Enhanced Mobile Navigation Drawer
document.addEventListener("DOMContentLoaded", () => {
  const mobileToggle = document.querySelector(".mobile-nav-toggle");
  const cntrNav = document.querySelector(".cntr-nav");

  if (mobileToggle && cntrNav) {
    const toggleMenu = () => {
      const isActive = mobileToggle.classList.toggle("is-active");
      cntrNav.classList.toggle("nav-active");
      document.body.style.overflow = isActive ? "hidden" : "";
    };

    const closeMenu = () => {
      mobileToggle.classList.remove("is-active");
      cntrNav.classList.remove("nav-active");
      document.body.style.overflow = "";
    };

    mobileToggle.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleMenu();
    });

    // Close when clicking a nav link
    cntrNav.querySelectorAll("a").forEach(link => {
      link.addEventListener("click", closeMenu);
    });

    // Close when clicking outside of the drawer
    document.addEventListener("click", (e) => {
      if (cntrNav.classList.contains("nav-active") && !cntrNav.contains(e.target) && !mobileToggle.contains(e.target)) {
        closeMenu();
      }
    });

    // Close on Escape key
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && cntrNav.classList.contains("nav-active")) {
        closeMenu();
      }
    });
  }
});