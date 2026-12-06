const shotsContainer = document.getElementById('shots');
const shotButtons = [...document.querySelectorAll('.shot')];
const dotButtons = [...document.querySelectorAll('.shot-dot')];
const lightbox = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightbox-img');
const lightboxTitle = document.getElementById('lightbox-title');
const lightboxClose = document.getElementById('lightbox-close');
const lightboxPrev = document.getElementById('lightbox-prev');
const lightboxNext = document.getElementById('lightbox-next');

let activeIndex = 0;

function showShot(index) {
  const count = shotButtons.length;
  if (!count || !lightboxImg || !lightboxTitle) return;
  activeIndex = (index + count) % count;
  const btn = shotButtons[activeIndex];
  const img = btn.querySelector('img');
  if (!img) return;
  lightboxImg.src = img.currentSrc || img.src;
  lightboxImg.alt = img.alt;
  lightboxTitle.textContent = btn.dataset.label || '';
}

function openLightbox(index) {
  if (!lightbox) return;
  showShot(index);
  lightbox.showModal();
}

for (const btn of shotButtons) {
  btn.addEventListener('click', () => {
    openLightbox(Number(btn.dataset.index || 0));
  });
}

if (lightbox && lightboxClose && lightboxPrev && lightboxNext) {
  lightboxClose.addEventListener('click', () => lightbox.close());
  lightboxPrev.addEventListener('click', () => showShot(activeIndex - 1));
  lightboxNext.addEventListener('click', () => showShot(activeIndex + 1));

  lightbox.addEventListener('click', (event) => {
    if (event.target === lightbox) lightbox.close();
  });

  lightbox.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      showShot(activeIndex - 1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      showShot(activeIndex + 1);
    }
  });
}

function setActiveDot(index) {
  for (let i = 0; i < dotButtons.length; i++) {
    dotButtons[i].setAttribute('aria-current', i === index ? 'true' : 'false');
  }
}

for (const dot of dotButtons) {
  dot.addEventListener('click', () => {
    const idx = Number(dot.dataset.index || 0);
    const target = shotButtons[idx];
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'start' });
      setActiveDot(idx);
    }
  });
}

if (shotsContainer && dotButtons.length === shotButtons.length) {
  let scrollRaf = 0;
  shotsContainer.addEventListener(
    'scroll',
    () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        const containerLeft = shotsContainer.getBoundingClientRect().left;
        let closest = 0;
        let minDist = Number.POSITIVE_INFINITY;
        for (let i = 0; i < shotButtons.length; i++) {
          const dist = Math.abs(shotButtons[i].getBoundingClientRect().left - containerLeft - 24);
          if (dist < minDist) {
            minDist = dist;
            closest = i;
          }
        }
        setActiveDot(closest);
      });
    },
    { passive: true },
  );
}
