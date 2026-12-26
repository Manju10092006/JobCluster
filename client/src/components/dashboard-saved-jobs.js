/**
 * Dashboard Saved Jobs
 * Loads and displays saved jobs for authenticated users
 */

/**
 * Get JWT token from localStorage
 * PRIMARY KEY: jc_token
 */
function getToken() {
  return (
    localStorage.getItem('jc_token') ||
    localStorage.getItem('jwt') ||
    localStorage.getItem('authToken') ||
    localStorage.getItem('token') ||
    null
  );
}

// Keep existing card classes/text but never interpolate fields into HTML attributes.
function showSavedJobsMessage(container, text, classes) {
  const message = document.createElement('p');
  message.className = classes;
  message.textContent = text;
  container.replaceChildren(message);
}

function safeSavedJobUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 ||
      /[\u0000-\u001f\u007f\s\\]/.test(value) || !/^https?:\/\//i.test(value)) return null;
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) && parsed.hostname &&
      !parsed.username && !parsed.password ? value : null;
  } catch {
    return null;
  }
}

function savedJobCard(job) {
  const field = (value, fallback) => typeof value === 'string' && value ? value : fallback;
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const card = element('div', 'saved-job-card');
  const main = element('div', 'saved-job-main');
  const details = element('div', 'saved-job-text');
  details.append(
    element('div', 'saved-job-title', field(job?.title, 'N/A')),
    element('div', 'saved-job-meta', field(job?.company, 'N/A') + ' • ' + field(job?.location, 'N/A'))
  );
  const actions = element('div', 'saved-job-actions');
  const view = element('a', 'btn btn-view-job', 'View');
  const link = safeSavedJobUrl(job?.url) || safeSavedJobUrl(job?.applyLink);
  view.setAttribute('href', link || '#');
  view.setAttribute('target', '_blank');
  view.setAttribute('rel', 'noopener noreferrer');
  if (!link) view.setAttribute('aria-disabled', 'true');
  const remove = element('button', 'btn btn-remove-job', 'Remove');
  remove.type = 'button';
  if (typeof job?.jobId === 'string' && job.jobId.trim() && job.jobId.length <= 2048 &&
      !/[\u0000-\u001f\u007f]/.test(job.jobId)) {
    // setAttribute stores quotes as literal data; it never parses markup.
    remove.setAttribute('data-id', job.jobId);
  } else {
    remove.disabled = true;
  }
  actions.append(view, remove);
  main.append(details, actions);
  card.append(main);
  return card;
}

// Load saved jobs function
async function loadDashboardSavedJobs() {
  const token = getToken();

  const container = document.getElementById("dashboardSavedJobsContainer");
  if (!container) {
    // Container not found, try again after a short delay (in case it's loaded dynamically)
    setTimeout(loadDashboardSavedJobs, 500);
    return;
  }

  if (!token) {
    container.innerHTML = `
      <p class="text-gray-500 text-center mt-4">Please login to see saved jobs.</p>
    `;
    return;
  }

  try {
    const response = await fetch("https://jobcluster-1.onrender.com/api/saved-jobs", {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (response.status === 401) {
      container.innerHTML = `
        <p class="text-gray-500 text-center mt-4">Please login to see saved jobs.</p>
      `;
      return;
    }

    const data = await response.json();
    
    if (!response.ok || data?.success !== true) {
      showSavedJobsMessage(container, 'Error: Failed to load saved jobs', 'text-red-600 text-center mt-4');
      return;
    }
    
    if (!Array.isArray(data.jobs) || data.jobs.length === 0) {
      container.innerHTML = `
        <p class="text-gray-500 text-center mt-4">No saved jobs found.</p>
      `;
      return;
    }

    console.log('Loaded saved jobs:', data.jobs.length);
    
    const fragment = document.createDocumentFragment();
    for (const job of data.jobs) fragment.append(savedJobCard(job));
    container.replaceChildren(fragment);

    // Attach remove button listeners
    attachRemoveListeners();
  } catch (err) {
    console.error('Error loading saved jobs');
    container.innerHTML = `
      <p class="text-red-600 text-center mt-4">Error loading saved jobs. Please refresh the page.</p>
    `;
  }
}

// Attach remove button click listeners
function attachRemoveListeners() {
  const container = document.getElementById("dashboardSavedJobsContainer");
  if (!container) return;

  // Remove old listeners by cloning the container
  const newContainer = container.cloneNode(true);
  container.parentNode.replaceChild(newContainer, container);

  // Add new listener
  newContainer.addEventListener("click", async (e) => {
    if (e.target.closest('a[aria-disabled="true"]')) {
      e.preventDefault();
      return;
    }
    const removeButton = e.target.closest('.btn-remove-job');
    if (!removeButton || removeButton.disabled) return;
    const jobId = removeButton.getAttribute('data-id');
    if (!jobId) return;
    const currentToken = getToken();

    if (!currentToken) {
      alert('Please login to remove saved jobs.');
      return;
    }

    try {
      const deleteResponse = await fetch("https://jobcluster-1.onrender.com/api/saved-jobs", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${currentToken}`,
        },
        body: JSON.stringify({ jobId }),
      });

      const deleteData = await deleteResponse.json();

      if (deleteResponse.ok && deleteData.success) {
        // Remove the card with animation
        const card = removeButton.closest('.saved-job-card');
        if (card) {
          card.style.opacity = '0';
          card.style.transform = 'translateY(-10px)';
          setTimeout(() => {
            card.remove();
            // Reload if empty
            const updatedContainer = document.getElementById("dashboardSavedJobsContainer");
            if (updatedContainer && updatedContainer.children.length === 0) {
              updatedContainer.innerHTML = `
                <p class="text-gray-500 text-center mt-4">No saved jobs found.</p>
              `;
            }
          }, 300);
        }
      } else {
        alert('Failed to remove job. Please try again.');
      }
    } catch (err) {
      console.error('Error removing saved job');
      alert('Network error. Please try again.');
    }
  });
}

// Initialize on DOM ready
document.addEventListener("DOMContentLoaded", () => {
  loadDashboardSavedJobs();

  // Also load when saved jobs view becomes visible (using MutationObserver)
  const savedJobsView = document.getElementById("view-saved-jobs");
  if (savedJobsView) {
    const observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (mutation.type === 'attributes' && mutation.attributeName === 'class') {
          const isVisible = !savedJobsView.classList.contains('hidden');
          if (isVisible) {
            // View became visible, refresh saved jobs
            loadDashboardSavedJobs();
          }
        }
      });
    });

    observer.observe(savedJobsView, {
      attributes: true,
      attributeFilter: ['class']
    });
  }

  // Also listen for hash changes (in case navigation uses hash)
  window.addEventListener('hashchange', () => {
    const container = document.getElementById("dashboardSavedJobsContainer");
    if (container && container.closest('#view-saved-jobs') && !container.closest('#view-saved-jobs').classList.contains('hidden')) {
      loadDashboardSavedJobs();
    }
  });
});

// Export function for manual refresh
if (typeof window !== 'undefined') {
  window.refreshDashboardSavedJobs = loadDashboardSavedJobs;
}

// Escape HTML to prevent XSS
function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

