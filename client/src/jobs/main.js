// Main JavaScript for Jobs Page - Filtering, Pagination, and Navigation

// Helper function to escape HTML
function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// State
let currentPage = 1;
const jobsPerPage = 6; // Frontend pagination - 6 jobs per page
let jooblePage = 1; // Current page for Jooble API
let isLoading = false;
let pendingSearch = null; // Only identical in-flight searches are deduplicated.
let searchGeneration = 0; // Every fresh search supersedes older results.
let activeJobRequest = null;
const JOB_SEARCH_DEADLINE_MS = 12000; // Bound headers and body; user retries explicitly.
let hasMoreJobs = true;
let allJobs = []; // Store all jobs from Jooble API (accumulated)
let filteredJobs = [];
let searchFailed = false;
let appendFailed = false;
const SEARCH_UNAVAILABLE = 'Job search is unavailable. Please try again.';

async function readJobSearch(response) {
    const data = await response.json();
    if (response.ok && Array.isArray(data?.jobs)) {
        if (data.success === true) return data.jobs;
        if (data.success === false && data.jobs.length === 0 && !Object.hasOwn(data, 'error')) return [];
    }
    throw new Error(SEARCH_UNAVAILABLE);
}

// Supersession cancels the actual network request; generation checks still protect
// the UI if a transport cannot honor cancellation.
function beginJobRequest() {
    activeJobRequest?.abort();
    const controller = new AbortController();
    activeJobRequest = controller;
    return controller;
}

function finishJobRequest(controller) {
    if (activeJobRequest === controller) activeJobRequest = null;
}

async function requestJobSearch(url, payload, controller) {
    const { signal } = controller;
    let cancel;
    const aborted = new Promise((_, reject) => {
        cancel = () => reject(new Error(SEARCH_UNAVAILABLE));
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
    });
    const timer = setTimeout(() => controller.abort(), JOB_SEARCH_DEADLINE_MS);
    try {
        const request = (async () => {
            if (signal.aborted) throw new Error(SEARCH_UNAVAILABLE);
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal
            });
            return readJobSearch(response);
        })();
        return await Promise.race([request, aborted]);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
    }
}

let activeFilters = {
    search: '',
    location: '',
    experience: [],
    salary: [],
    jobType: [],
    companyType: [],
    postedDate: null,
    industry: []
};

// Explicit dashboard context is local to this jobs entry, never a search payload.
let jobContext = { city: '', skills: [] };

function readDashboardContext(urlParams) {
    const city = (urlParams.get('cityContext') || '').trim();
    let skills = [];
    if (urlParams.get('resumeContext') === '1') {
        try {
            const raw = localStorage.getItem('resume_skills') || '[]';
            if (raw.length <= 16384) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    skills = [...new Set(parsed.slice(0, 64)
                        .filter(value => typeof value === 'string')
                        .map(value => value.trim().toLowerCase())
                        .filter(value => value.length > 0 && value.length <= 80))];
                }
            }
        } catch {
            // A storage denial or old malformed value must not break the search.
        }
    }
    return { city: city.length <= 80 && !/[\u0000-\u001f\u007f]/.test(city) ? city : '', skills };
}

function matchesDashboardContext(job) {
    if (jobContext.city && !String(job.location || '').toLowerCase().includes(jobContext.city.toLowerCase())) return false;
    if (jobContext.skills.length === 0) return true;
    // Search real listing fields rather than rendered button/DOM text.
    const values = [job.title, job.company, job.location, job.jobType, job.salary, job.description,
        ...(Array.isArray(job.badges) ? job.badges : []), ...(Array.isArray(job.skills) ? job.skills : [])];
    const searchable = values.filter(value => typeof value === 'string').join(' ').toLowerCase();
    return jobContext.skills.some(skill => searchable.includes(skill));
}

function removeContextParam(name) {
    const params = new URLSearchParams(window.location.search);
    if (!params.has(name)) return;
    params.delete(name);
    const query = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (query ? '?' + query : '') + (window.location.hash || ''));
}

// Category to skills mapping for filtering
// If category doesn't match directly, use these related skills for search
// Defined early so it's available in DOMContentLoaded
const categoryToSkills = Object.assign(Object.create(null), {
    'Software Engineering': ['javascript', 'react', 'node', 'backend'],
    'Data Science': ['python', 'data science', 'machine learning'],
    'Product Management': ['product manager', 'roadmap', 'stakeholder'],
    'UI/UX Design': ['ui designer', 'ux', 'figma'],
    'Marketing': ['digital marketing', 'seo', 'content'],
    'Human Resources': ['hr', 'recruiter', 'talent acquisition'],
    'Sales': ['sales executive', 'business development'],
    'Finance & Accounting': ['finance', 'accountant', 'accounts'],
    'AI/ML': ['ai engineer', 'machine learning', 'deep learning']
});

// Scroll Reveal Observer - Performance optimized
let scrollRevealObserver = null;

function initScrollReveal() {
    // Clean up previous observer
    if (scrollRevealObserver) {
        scrollRevealObserver.disconnect();
    }
    
    // Create IntersectionObserver for scroll reveal
    scrollRevealObserver = new IntersectionObserver((entries) => {
        entries.forEach((entry, index) => {
            if (entry.isIntersecting) {
                // Add stagger delay based on card index
                const cardIndex = parseInt(entry.target.dataset.index) || 0;
                const delay = cardIndex * 80; // 80ms stagger
                
                setTimeout(() => {
                    entry.target.classList.remove('job-card-reveal');
                    entry.target.classList.add('job-card-revealed');
                }, delay);
                
                // Unobserve after reveal for performance
                scrollRevealObserver.unobserve(entry.target);
            }
        });
    }, {
        threshold: 0.1,
        rootMargin: '0px 0px -50px 0px'
    });
    
    // Observe all job cards
    document.querySelectorAll('.job-card-reveal').forEach(card => {
        scrollRevealObserver.observe(card);
    });
}

// Fetch jobs from Jooble API
async function fetchJobsFromJooble(query = 'developer', location = '', page = 1, append = false) {
    if (isLoading || pendingSearch) return;
    const generation = ++searchGeneration;
    const controller = beginJobRequest();
    isLoading = true;
    showLoadingState();
    
    try {
        const jobs = await requestJobSearch('/api/jobs/search', {
            keywords: query.trim() || 'developer',
            location: location.trim() || '',
            page: page
        }, controller);
        if (generation !== searchGeneration) return;
        searchFailed = false;
        appendFailed = false;

        if (jobs.length === 0) {
            hasMoreJobs = false;
            hideLoadingState();
            if (!append) {
                renderJobs([]);
                updateResultsCount();
            } else {
                const loadMoreBtn = document.getElementById('load-more-btn');
                if (loadMoreBtn) loadMoreBtn.style.display = 'none';
                updateResultsCount();
            }
            isLoading = false;
            return;
        }

        // Map Jooble jobs to our format
        const formattedJobs = jobs.map((job, idx) => ({
            id: `jooble-${page}-${idx}`,
            title: job.title || 'N/A',
            company: job.company || 'N/A',
            logo: '', // Jooble doesn't provide logos
            location: job.location || 'N/A',
            salary: job.salary || 'Not specified',
            experience: '',
            jobType: job.type || 'Full-time',
            companyType: '',
            industry: '',
            postedDays: 0,
            description: job.snippet || '',
            badges: job.type === 'Remote' ? ['Remote'] : [],
            skills: [],
            applyLink: job.url || '#'
        }));

        if (append) {
            // Append to existing jobs
            allJobs = [...allJobs, ...formattedJobs];
        } else {
            // Replace all jobs
            allJobs = formattedJobs;
            jooblePage = 1;
            hasMoreJobs = true;
        }

        hideLoadingState();
        applyLocalFilters();
        
        // Show/hide load more button
        updateLoadMoreButton();

    } catch {
        if (generation !== searchGeneration) return;
        hideLoadingState();
        if (!append) showSearchFailure();
        else {
            jooblePage--;
            appendFailed = true;
            updateResultsCount();
        }
    } finally {
        finishJobRequest(controller);
        if (generation === searchGeneration) {
            isLoading = false;
            if (append) updateLoadMoreButton();
        }
    }
}

// Show loading state
function showLoadingState() {
    const container = document.getElementById('jobs-container');
    if (container) {
        const loadingHtml = `
            <div class="flex items-center justify-center py-12">
                <div class="text-center">
                    <div class="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-primary mb-4"></div>
                    <p class="text-gray-600">Loading jobs...</p>
                </div>
            </div>
        `;
        if (allJobs.length === 0) {
            container.innerHTML = loadingHtml;
        }
    }
}

// Hide loading state
function hideLoadingState() {
    // Loading state is replaced by renderJobs, so nothing needed here
}

// Show/hide loader
function showLoader(show) {
    if (show) {
        showLoadingState();
    } else {
        hideLoadingState();
    }
}

// Show error message
function showError(message) {
    const container = document.getElementById('jobs-container');
    const emptyState = document.getElementById('empty-state');
    
    if (container) {
        container.innerHTML = '';
    }
    
    if (emptyState) {
        emptyState.classList.remove('hidden');
        const title = emptyState.querySelector('h3');
        if (title) {
            title.textContent = message || 'Error loading jobs';
        }
    }
}

// Show empty state
function showEmptyState(message = 'No jobs found') {
    const container = document.getElementById('jobs-container');
    const emptyState = document.getElementById('empty-state');
    
    if (container) {
        container.innerHTML = '';
    }
    
    if (emptyState) {
        emptyState.classList.remove('hidden');
        const title = emptyState.querySelector('h3');
        if (title) {
            title.textContent = message;
        }
    }
}

// Update Load More button visibility
function updateLoadMoreButton() {
    const loadMoreBtn = document.getElementById('load-more-btn');
    if (loadMoreBtn) {
        if (hasMoreJobs && filteredJobs.length > 0 && !isLoading) {
            loadMoreBtn.style.display = 'block';
            loadMoreBtn.disabled = false;
            loadMoreBtn.innerHTML = `
                <span>Load More Jobs</span>
                <i class="ri-arrow-down-line"></i>
            `;
        } else if (isLoading) {
            loadMoreBtn.disabled = true;
            loadMoreBtn.innerHTML = `
                <span>Loading...</span>
                <div class="inline-block animate-spin rounded-full h-4 w-4 border-b-2 border-white"></div>
            `;
        } else {
            loadMoreBtn.style.display = 'none';
        }
    } else {
        // Button doesn't exist yet, renderPagination will create it
        renderPagination();
    }
}

// Load More handler
function loadMoreJobs() {
    if (isLoading || pendingSearch || !hasMoreJobs) return;
    
    jooblePage++;
    const query = activeFilters.search || document.getElementById('search-input')?.value.trim() || 'developer';
    const location = activeFilters.location || document.getElementById('location-input')?.value.trim() || '';
    
    fetchJobsFromJooble(query, location, jooblePage, true);
}

// Make loadMoreJobs available globally
window.loadMoreJobs = loadMoreJobs;

// Load jobs from static data (fallback - kept for compatibility)
function loadJobs() {
    // Auto-fetch default jobs from Jooble API
    const urlParams = new URLSearchParams(window.location.search);
    const queryParam = urlParams.get('query') || urlParams.get('search') || 'developer';
    const locationParam = urlParams.get('location') || 'India'; // Default to India
    
    // Set initial filters from URL
    if (queryParam) {
        activeFilters.search = queryParam;
        const searchInput = document.getElementById('search-input');
        if (searchInput) searchInput.value = queryParam;
    }
    
    // Always set location to India if not specified
    activeFilters.location = locationParam;
    const locationInput = document.getElementById('location-input');
    if (locationInput) {
        locationInput.value = locationParam;
    }
    
    // Fetch from Jooble API
    fetchJobsFromJooble(queryParam, locationParam, 1, false);
}

function jobWebUrl(value) {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) return '';
    try {
        const url = new URL(value);
        return url.username || url.password ? '' : url.href;
    } catch {
        return '';
    }
}

function makeCompanyFallback(initial) {
    const tile = document.createElement('div');
    tile.className = 'w-14 h-14 rounded-xl bg-gradient-to-br from-primary/20 to-primary/40 flex items-center justify-center text-primary font-bold text-xl';
    tile.textContent = initial;
    return tile;
}

function handleImageError(img) {
    if (img.dataset.fallback) img.replaceWith(makeCompanyFallback(img.dataset.fallback));
}

// Initialize filters and listeners before the page's single startup search.
document.addEventListener('DOMContentLoaded', () => {
    parseURLParams();
    setupFilterListeners();
    setupSearchListeners();
});

// Helper function to get URL parameter
function getURLParam(name) {
    const urlParams = new URLSearchParams(window.location.search);
    return urlParams.get(name) || '';
}

// Parse URL parameters from homepage
function parseURLParams() {
    const urlParams = new URLSearchParams(window.location.search);
    jobContext = readDashboardContext(urlParams);
    
    // Category parameter - map to related skills
    if (urlParams.has('category')) {
        const category = urlParams.get('category');
        const relatedSkills = categoryToSkills[category] || [category.toLowerCase()];
        
        // Join skills array into a search query string
        const skillsQuery = relatedSkills.join(' ');
        activeFilters.search = skillsQuery;
        const searchInput = document.getElementById('search-input');
        if (searchInput) {
            searchInput.value = skillsQuery;
        }
        
        // Store category for filtering
        activeFilters.category = category;
        activeFilters.relatedSkills = relatedSkills;
        
        // When category is clicked, always set location to India
        activeFilters.location = 'India';
        const locationInput = document.getElementById('location-input');
        if (locationInput) {
            locationInput.value = 'India';
        }
    } else if (urlParams.has('search')) {
        activeFilters.search = urlParams.get('search');
        const searchInput = document.getElementById('search-input');
        if (searchInput) {
            searchInput.value = activeFilters.search;
        }
        
        // Location - always use India when search parameter is present (from dashboard city clicks)
        // This ensures city names from dashboard are ignored and location always shows India
        activeFilters.location = 'India';
        const locationInput = document.getElementById('location-input');
        if (locationInput) {
            locationInput.value = 'India';
        }
    } else if (urlParams.has('role')) {
        activeFilters.search = urlParams.get('role');
        const searchInput = document.getElementById('search-input');
        if (searchInput) {
            searchInput.value = activeFilters.search;
        }
        
        // Location - default to India if not specified in URL
        if (urlParams.has('location')) {
            activeFilters.location = urlParams.get('location');
        } else {
            activeFilters.location = 'India';
        }
        const locationInput = document.getElementById('location-input');
        if (locationInput) {
            locationInput.value = activeFilters.location;
        }
    } else {
        // No category/search/role - just set location default
        if (urlParams.has('location')) {
            activeFilters.location = urlParams.get('location');
        } else {
            activeFilters.location = 'India';
        }
        const locationInput = document.getElementById('location-input');
        if (locationInput) {
            locationInput.value = activeFilters.location;
        }
    }
    
    // Accept exact values represented by the existing filter controls, not
    // arbitrary URL strings or CSS selector fragments. On-site is a legacy
    // job-type URL option even though the current UI has no On-site checkbox.
    for (const key of ['experience', 'jobType', 'companyType', 'industry']) {
        const value = urlParams.get(key);
        if (value === null) continue;
        const checkbox = findFilterInput(key, value);
        if (checkbox || (key === 'jobType' && value === 'On-site')) {
            activeFilters[key] = [value];
            if (checkbox) checkbox.checked = true;
        }
    }

    // Company (search by company name)
    if (urlParams.has('company')) {
        activeFilters.search = urlParams.get('company');
        document.getElementById('search-input').value = activeFilters.search;
    }
}

// Compare exact DOM data values, never interpolate URL or tag data into selectors.
function findFilterInput(key, value) {
    return Array.from(document.querySelectorAll('.filter-checkbox, .filter-radio'))
        .find(input => input.dataset.filter === key && input.value === String(value));
}

// Set up filter checkboxes and radio buttons
function setupFilterListeners() {
    // Checkboxes
    document.querySelectorAll('.filter-checkbox').forEach(checkbox => {
        checkbox.addEventListener('change', (e) => {
            const filterType = e.target.dataset.filter;
            const value = e.target.value;
            
            if (e.target.checked) {
                if (!activeFilters[filterType].includes(value)) {
                    activeFilters[filterType].push(value);
                }
            } else {
                activeFilters[filterType] = activeFilters[filterType].filter(v => v !== value);
            }
            
            currentPage = 1;
            // Apply filters to existing jobs (client-side filtering)
            applyLocalFilters();
        });
    });
    
    // Radio buttons (Posted Date)
    document.querySelectorAll('.filter-radio').forEach(radio => {
        radio.addEventListener('change', (e) => {
            activeFilters.postedDate = parseInt(e.target.value);
            currentPage = 1;
            // Apply filters to existing jobs (client-side filtering)
            applyLocalFilters();
        });
    });
}

// Set up search input listeners
function setupSearchListeners() {
    const searchInput = document.getElementById('search-input');
    const locationInput = document.getElementById('location-input');
    
    if (!searchInput || !locationInput) return;
    
    // Both inputs share one debounce for the current query/location pair.
    let searchTimeout;
    const submit = () => {
        clearTimeout(searchTimeout);
        searchJobsOnce(searchInput.value.trim(), locationInput.value.trim() || "India");
    };
    for (const input of [searchInput, locationInput]) {
        input.addEventListener('input', () => {
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(submit, 500);
        });
        input.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
    }

    // Search button click - uses searchJobsOnce wrapper
    const searchBtn = document.getElementById("searchBtn");
    if (searchBtn) {
        searchBtn.addEventListener("click", () => {
            const keywords = document.getElementById("search-input").value.trim();
            const location = document.getElementById("location-input").value.trim() || "India";
            clearTimeout(searchTimeout);
            searchJobsOnce(keywords, location);
        });
    }
}

// Global applyFilters function for onclick handlers - uses searchJobsOnce
window.applyFilters = function() {
    const searchInput = document.getElementById('search-input');
    const locationInput = document.getElementById('location-input');
    const query = searchInput?.value.trim() || '';
    const location = locationInput?.value.trim() || 'India';
    
    searchJobsOnce(query, location);
};

// Apply all filters and render (client-side filtering of already fetched jobs)
function applyLocalFilters() {
    // Filter jobs from Jooble API results
    filteredJobs = allJobs.filter(job => {
        if (!matchesDashboardContext(job)) return false;
        // Category-based filtering: if category is set, filter by category name or related skills
        if (activeFilters.category && activeFilters.categorySkills) {
            const jobText = `${job.title} ${job.description} ${job.company}`.toLowerCase();
            const categoryLower = activeFilters.category.toLowerCase();
            const hasCategoryMatch = jobText.includes(categoryLower);
            
            // If category doesn't match, check related skills
            if (!hasCategoryMatch) {
                const hasSkillMatch = activeFilters.categorySkills.some(skill => 
                    jobText.includes(skill.toLowerCase())
                );
                if (!hasSkillMatch) {
                    return false; // Filter out jobs that don't match category or related skills
                }
            }
        }
        
        // Job Type filter (Remote/On-site/Full-time/etc)
        if (activeFilters.jobType.length > 0) {
            const jobTypeMatch = activeFilters.jobType.some(type => {
                // Check if job has Remote badge or jobType is Remote
                if (type === 'Remote' && (job.jobType === 'Remote' || (job.badges && job.badges.includes('Remote')))) return true;
                // Preserve the existing On-site filter for non-remote types.
                if (type === 'On-site' && job.jobType !== 'Remote' && !(job.badges && job.badges.includes('Remote'))) return true;
                // Direct match
                if (job.jobType === type) return true;
                return false;
            });
            if (!jobTypeMatch) return false;
        }
        
        return true;
    });
    
    // Reset to page 1 when filters change
    currentPage = 1;
    renderJobs();
    renderActiveFilters();
    updateResultsCount();
}

// Extract salary number from string (e.g., "₹18-25 LPA" -> 18)
function extractSalaryNumber(salaryStr) {
    const match = salaryStr.match(/₹(\d+)/);
    return match ? parseInt(match[1]) : 0;
}

// Render job cards - accepts jobs array directly from API
function renderJobs(jobs) {
    const container = document.getElementById('jobs-container');
    const emptyState = document.getElementById('empty-state');
    
    if (!container) return;
    
    // A fresh response replaces the local result set, then runs the same
    // filtering/pagination path as an existing checkbox or radio change.
    if (jobs !== undefined) {
        allJobs = jobs.map((job, idx) => ({
            id: job.id || `jooble-${Date.now()}-${idx}`,
            title: job.title || 'N/A',
            company: job.company || 'N/A',
            logo: job.logo || '',
            location: job.location || 'N/A',
            salary: job.salary || 'Not specified',
            experience: '',
            jobType: job.type || 'Full-time',
            companyType: '',
            industry: '',
            postedDays: 0,
            description: job.snippet || '',
            badges: job.type === 'Remote' ? ['Remote'] : [],
            skills: [],
            applyLink: job.url || '#'
        }));
        jooblePage = 1;
        hasMoreJobs = jobs.length > 0;
        applyLocalFilters();
        return;
    }

    if (filteredJobs.length === 0) {
        showEmptyState(searchFailed ? SEARCH_UNAVAILABLE : 'No jobs found');
        renderPagination();
        return;
    }

    if (emptyState) emptyState.classList.add('hidden');

    // Frontend pagination - show only 6 jobs per page
    const indexOfLastJob = currentPage * jobsPerPage;
    const indexOfFirstJob = indexOfLastJob - jobsPerPage;
    const currentJobs = filteredJobs.slice(indexOfFirstJob, indexOfLastJob);
    
    // Parse only repository-owned markup; provider fields are assigned as DOM data.
    const template = document.createElement('template');
    template.innerHTML = `
        <div class="job-card job-card-reveal rounded-2xl p-6 shadow-sm">
            <div class="flex flex-col md:flex-row gap-4">
                <!-- Company Logo -->
                <div class="flex-shrink-0">

                </div>

                <!-- Job Details -->
                <div class="flex-1 min-w-0">
                    <div class="flex flex-wrap items-start justify-between gap-2 mb-2">
                        <div>
                            <h3 class="text-lg font-bold text-gray-900 hover:text-primary transition-colors cursor-pointer"></h3>
                            <p class="text-sm font-medium text-gray-600"></p>
                        </div>
                        <div class="flex gap-2">
                            <span hidden></span>
                        </div>
                    </div>

                    <div class="flex flex-wrap items-center gap-4 text-sm text-gray-500 mb-3">
                        <span class="flex items-center gap-1">
                            <i class="ri-map-pin-line"></i>

                        </span>
                        <span class="flex items-center gap-1">
                            <i class="ri-money-rupee-circle-line"></i>

                        </span>
                        <span class="flex items-center gap-1">
                            <i class="ri-briefcase-line"></i>

                        </span>
                    </div>
                </div>

                <!-- Action Buttons -->
                <div class="flex md:flex-col gap-2 md:ml-4">
                    <a target="_blank" rel="noopener noreferrer" class="apply-btn flex-1 md:flex-none bg-primary text-white px-6 py-2.5 rounded-xl font-semibold text-sm flex items-center justify-center gap-2 hover:bg-primary-hover transition-colors">
                        Apply Now
                        <i class="ri-arrow-right-line arrow-icon"></i>
                    </a>
                    <button class="save-btn flex-1 md:flex-none border border-gray-200 text-gray-700 px-6 py-2.5 rounded-xl font-medium text-sm flex items-center justify-center gap-2 hover:bg-gray-50 transition-colors">
                        <i class="ri-bookmark-line transition-transform"></i>
                        Save
                    </button>
                </div>
            </div>
        </div>
    `;
    const cards = currentJobs.map((job, index) => {
        const card = template.content.firstElementChild.cloneNode(true);
        card.dataset.index = index;
        const initial = typeof job.company === 'string' && job.company ? job.company.charAt(0).toUpperCase() : '?';
        const logoUrl = jobWebUrl(job.logo) || (typeof job.logo === 'string' && /^images\/[\w.-]+\.(?:avif|gif|jpe?g|png|webp)$/i.test(job.logo) ? job.logo : '');
        const logoSlot = card.querySelector('.flex-shrink-0');
        if (logoUrl) {
            const img = document.createElement('img');
            img.className = 'w-14 h-14 rounded-xl object-cover company-logo';
            img.alt = (job.company || 'N/A') + ' logo';
            img.dataset.fallback = initial;
            img.addEventListener('error', () => handleImageError(img), { once: true });
            img.src = logoUrl;
            logoSlot.append(img);
        } else {
            logoSlot.append(makeCompanyFallback(initial));
        }

        card.querySelector('h3').textContent = job.title || 'N/A';
        card.querySelector('p').textContent = job.company || 'N/A';
        const jobType = job.type || job.jobType || 'Full-time';
        const badges = Array.isArray(job.badges) ? job.badges : [];
        const badge = jobType === 'Remote' || badges.includes('Remote') ? 'Remote' : badges[0];
        const badgeSlot = card.querySelector('span[hidden]');
        if (typeof badge === 'string' && badge) {
            badgeSlot.className = 'badge ' + getBadgeClass(badge);
            badgeSlot.textContent = badge;
            badgeSlot.hidden = false;
        } else {
            badgeSlot.remove();
        }
        for (const [icon, label] of [
            ['map-pin', job.location || 'N/A'],
            ['money-rupee-circle', job.salary || 'Not specified'],
            ['briefcase', job.jobType || 'Full-time']
        ]) {
            card.querySelector('.ri-' + icon + '-line').after(document.createTextNode(label));
        }

        const apply = card.querySelector('.apply-btn');
        const applyUrl = jobWebUrl(job.applyLink || job.url);
        if (applyUrl) {
            apply.href = applyUrl;
        } else {
            apply.setAttribute('aria-disabled', 'true');
            apply.removeAttribute('target');
        }
        card.querySelector('.save-btn').dataset.job = JSON.stringify({
            id: job.id || 'job-' + index,
            title: job.title || 'N/A',
            company: job.company || 'N/A',
            location: job.location || 'N/A',
            salary: job.salary || '',
            jobType: job.jobType || 'Full-time',
            url: applyUrl || '#',
            logo: logoUrl,
            description: job.description || job.snippet || ''
        });
        return card;
    });
    container.replaceChildren(...cards);

    // Initialize scroll reveal for job cards
    initScrollReveal();
    
    // Render pagination
    renderPagination();
}

// Get badge CSS class
function getBadgeClass(badge) {
    switch(badge.toLowerCase()) {
        case 'remote': return 'badge-remote';
        case 'fresher': return 'badge-fresher';
        case 'fast hiring': return 'badge-fast';
        default: return 'badge-remote';
    }
}

// Format experience
function formatExperience(exp) {
    if (exp === '0-1') return 'Fresher';
    if (exp === '10+') return '10+ years';
    return exp + ' years';
}

// Format posted date
function formatPostedDate(days) {
    if (days === 0) return 'Today';
    if (days === 1) return 'Yesterday';
    return `${days} days ago`;
}

// Handle page change for frontend pagination
function handlePageChange(pageNumber) {
    const totalPages = Math.ceil(filteredJobs.length / jobsPerPage);
    if (pageNumber < 1 || pageNumber > totalPages) return;
    
    currentPage = pageNumber;
    renderJobs(); // Re-render with new page
    window.scrollTo({ top: 0, behavior: "smooth" });
}

// Render pagination UI
function renderPagination() {
    const container = document.getElementById('pagination');
    if (!container) return;
    
    const totalPages = Math.ceil(filteredJobs.length / jobsPerPage);
    
    if (totalPages <= 1) {
        container.innerHTML = '';
        return;
    }
    
    let html = '';
    
    // Previous button
    html += `
        <button onclick="handlePageChange(${currentPage - 1})" 
                ${currentPage === 1 ? 'disabled' : ''}
                class="pagination-btn pagination-arrow ${currentPage === 1 ? 'disabled' : ''}">
            ❮
        </button>
    `;
    
    // Page numbers - show up to 5 pages
    const maxVisible = 5;
    let startPage = Math.max(1, currentPage - Math.floor(maxVisible / 2));
    let endPage = Math.min(totalPages, startPage + maxVisible - 1);
    
    if (endPage - startPage < maxVisible - 1) {
        startPage = Math.max(1, endPage - maxVisible + 1);
    }
    
    // First page and ellipsis
    if (startPage > 1) {
        html += `<button onclick="handlePageChange(1)" class="pagination-btn">1</button>`;
        if (startPage > 2) {
            html += `<span class="pagination-ellipsis">...</span>`;
        }
    }
    
    // Page numbers
    for (let i = startPage; i <= endPage; i++) {
        html += `
            <button onclick="handlePageChange(${i})" 
                    class="pagination-btn ${i === currentPage ? 'active-page' : ''}">
                ${i}
            </button>
        `;
    }
    
    // Last page and ellipsis
    if (endPage < totalPages) {
        if (endPage < totalPages - 1) {
            html += `<span class="pagination-ellipsis">...</span>`;
        }
        html += `<button onclick="handlePageChange(${totalPages})" class="pagination-btn">${totalPages}</button>`;
    }
    
    // Next button
    html += `
        <button onclick="handlePageChange(${currentPage + 1})" 
                ${currentPage === totalPages ? 'disabled' : ''}
                class="pagination-btn pagination-arrow ${currentPage === totalPages ? 'disabled' : ''}">
            ❯
        </button>
    `;
    
    container.innerHTML = html;
}

// Make handlePageChange available globally
window.handlePageChange = handlePageChange;

// Go to specific page (deprecated - using Load More instead)
// Kept for compatibility but not used with Jooble API
function goToPage(page) {
    // Not used with Jooble API - pagination handled by Load More
    return;
}

// Render active filters tags
function renderActiveFilters() {
    const container = document.getElementById('active-filters');
    if (!container) return;

    const tags = [];
    const addTag = (key, value, label) => {
        const tag = document.createElement('span');
        tag.className = 'inline-flex items-center gap-1 px-3 py-1 bg-primary/10 text-primary text-sm font-medium rounded-full';
        tag.textContent = String(label);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'hover:text-primary-hover';
        button.setAttribute('aria-label', 'Remove ' + String(label));
        button.addEventListener('click', () => removeFilter(key, value));
        const icon = document.createElement('i');
        icon.className = 'ri-close-line';
        button.append(icon);
        tag.append(button);
        tags.push(tag);
    };

    for (const [key, value] of Object.entries(activeFilters)) {
        if (Array.isArray(value)) {
            value.forEach(v => addTag(key, v, formatFilterLabel(key, v)));
        } else if (value && typeof value === 'string' && key !== 'search' && key !== 'location') {
            addTag(key, value, formatFilterLabel(key, value));
        } else if (typeof value === 'number' && key === 'postedDate') {
            addTag(key, value, 'Last ' + value + ' days');
        }
    }

    if (jobContext.city) addTag('cityContext', '', 'City: ' + jobContext.city);
    if (jobContext.skills.length > 0) addTag('resumeContext', '', 'Resume skills');
    container.replaceChildren(...tags);
}

// Format filter label
function formatFilterLabel(key, value) {
    const labels = {
        experience: { '0-1': 'Fresher', '1-3': '1-3 yrs', '3-6': '3-6 yrs', '6-10': '6-10 yrs', '10+': '10+ yrs' },
        salary: { '0-5': '0-5 LPA', '5-10': '5-10 LPA', '10-20': '10-20 LPA', '20-35': '20-35 LPA', '35+': '35+ LPA' }
    };
    
    if (Object.hasOwn(labels, key) && Object.hasOwn(labels[key], value)) {
        return labels[key][value];
    }
    return value;
}

// Remove a specific filter
function removeFilter(key, value) {
    if (key === 'cityContext' || key === 'resumeContext') {
        if (key === 'cityContext') jobContext.city = '';
        else jobContext.skills = [];
        removeContextParam(key);
        applyLocalFilters();
        return;
    }
    if (Array.isArray(activeFilters[key])) {
        activeFilters[key] = activeFilters[key].filter(v => v !== value);
        // Uncheck the checkbox
        const checkbox = findFilterInput(key, value);
        if (checkbox) checkbox.checked = false;
    } else if (key === 'postedDate') {
        activeFilters[key] = null;
        // Uncheck radio
        document.querySelectorAll('.filter-radio').forEach(radio => {
            if (radio.dataset.filter === 'postedDate') radio.checked = false;
        });
    } else {
        activeFilters[key] = '';
        // Update input field
        if (key === 'search') {
            const searchInput = document.getElementById('search-input');
            if (searchInput) searchInput.value = '';
        } else if (key === 'location') {
            const locationInput = document.getElementById('location-input');
            if (locationInput) locationInput.value = '';
        }
    }
    
    currentPage = 1;
    
    // Apply filters to static data
    applyFilters();
}

// Clear all filters
function clearAllFilters() {
    jobContext = { city: '', skills: [] };
    activeFilters = {
        search: '',
        location: '',
        experience: [],
        salary: [],
        jobType: [],
        companyType: [],
        postedDate: null,
        industry: []
    };
    
    // Clear inputs
    const searchInput = document.getElementById('search-input');
    const locationInput = document.getElementById('location-input');
    if (searchInput) searchInput.value = '';
    if (locationInput) locationInput.value = '';
    
    // Uncheck all checkboxes and radios
    document.querySelectorAll('.filter-checkbox, .filter-radio').forEach(input => {
        input.checked = false;
    });
    
    currentPage = 1;
    
    // Apply filters to static data
    applyFilters();
    
    // Clear URL params
    window.history.replaceState({}, '', window.location.pathname);
}

// Update results count
function updateResultsCount() {
    const countEl = document.getElementById('results-count');
    if (!countEl) return;
    const total = filteredJobs.length;
    
    if (searchFailed) {
        countEl.textContent = 'Search unavailable';
    } else if (appendFailed) {
        countEl.textContent = 'Could not load more jobs. Please try again.';
    } else if (total === 0) {
        countEl.textContent = 'No jobs found';
    } else if (total === 1) {
        countEl.textContent = '1 job found';
    } else {
        countEl.textContent = `${total} jobs found`;
    }
}

// Search jobs function (actual API call logic)
async function searchJobs(query, location, generation, controller) {
    try {
        const jobs = await requestJobSearch("https://jobcluster-1.onrender.com/api/jobs/search", {
            query,     // MUST be query
            location   // MUST be location
        }, controller);
        if (generation !== searchGeneration) return;
        currentPage = 1;
        searchFailed = false;
        appendFailed = false;
        renderJobs(jobs);
        updateResultsCount();
    } catch {
        if (generation === searchGeneration) showSearchFailure();
    } finally {
        finishJobRequest(controller);
    }
}

function showSearchFailure() {
    currentPage = 1;
    searchFailed = true;
    appendFailed = false;
    renderJobs([]);
    updateResultsCount();
}

// Coalesce identical in-flight requests, but never discard a different search.
async function searchJobsOnce(query, location) {
    const key = JSON.stringify([query, location]);
    if (pendingSearch?.key === key) return pendingSearch.promise;
    const generation = ++searchGeneration;
    const controller = beginJobRequest();
    // A fresh search also supersedes any legacy load-more request.
    isLoading = false;
    // Category metadata is seeded by the initial category search. A different
    // keyword query must not keep applying that old category to fresh results.
    // Same-keyword and location-only searches retain the selected category.
    if (query !== activeFilters.search) {
        delete activeFilters.category;
        delete activeFilters.relatedSkills;
        delete activeFilters.categorySkills;
    }
    if (jobContext.city && location.trim().toLowerCase() !== activeFilters.location.trim().toLowerCase()) {
        jobContext.city = '';
        removeContextParam('cityContext');
    }
    activeFilters.search = query;
    activeFilters.location = location;
    const promise = searchJobs(query, location, generation, controller);
    pendingSearch = { key, promise };
    try {
        await promise;
    } finally {
        if (generation === searchGeneration) pendingSearch = null;
    }
}

// ❌ REMOVED: Any setInterval, window.onload, or oninput handlers that auto-trigger searchJobs
// Search only happens on button click, Enter key, or initial page load
// Auto-search is now handled in the main DOMContentLoaded event above

