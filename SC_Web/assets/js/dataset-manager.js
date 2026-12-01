/**
 * Dataset Manager JavaScript
 * Handles dataset operations and interactions
 */

// Helper function to get API base path (detects local vs server)
function getApiBasePath() {
    const isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    return isLocal ? '/api' : '/portal/api';
}

/** Mask query credentials / s3 userinfo for read-only UI (matches server url_redact.php). */
function redactUrlSecretsForDisplay(url) {
    let out = String(url == null ? '' : url).trim();
    if (!out) {
        return '';
    }
    if (/^s3:\/\//i.test(out)) {
        const rest = out.slice(5);
        const at = rest.indexOf('@');
        if (at !== -1 && rest.slice(0, at).includes(':')) {
            out = 's3://...@' + rest.slice(at + 1);
        }
    }
    const params = [
        'secret_key', 'access_key', 'secret_access_key', 'access_key_id', 'password', 'token',
        'api_key', 'apikey', 'signature', 'x-amz-signature', 'x-amz-security-token',
        'x-amz-credential', 'awsaccesskeyid',
    ];
    for (const p of params) {
        const re = new RegExp(`([?&]${p}=)([^&]*)`, 'gi');
        out = out.replace(re, '$1...');
    }
    return out;
}

class DatasetManager {
    constructor() {
        this.currentDataset = null;
        this.datasets = [];
        this.folders = [];
        this.isSelectingDataset = false; // Flag to prevent multiple simultaneous selections
        this.pendingSelection = null; // Store pending selection if one is already in progress
        this.currentUserEmail = null;
        this.userTeams = null; // { uuids: string[], names: string[] }
        this.focusedFolder = this.getFolderFromUrl(); // ?folder= deep-link / focus mode
        this.initialize();
    }

    /**
     * Initialize the dataset manager
     */
    initialize() {
        this.setupEventListeners();
        // Only load datasets if PHP hasn't already rendered them
        // Check if PHP has already rendered the dataset list (look for folder-details elements)
        const existingFolders = document.querySelectorAll('.folder-details').length;
        const existingDatasets = document.querySelectorAll('.dataset-link').length;
        
        if (existingFolders > 0 || existingDatasets > 0) {
            console.log(`Using PHP-rendered dataset list (${existingFolders} folders, ${existingDatasets} datasets)`);
            // Don't load/replace PHP content - just attach event listeners
            this.attachEventListenersToExisting();
            if (this.focusedFolder) {
                this.filterPhpSidebarToFolder(this.focusedFolder);
            }
            // Auto-refresh datasets on page load to ensure team/shared datasets are up-to-date
            // Use a small delay to avoid race conditions with other initialization
            setTimeout(() => {
                this.loadDatasets();
            }, 500);
        } else {
            // No PHP content found, load datasets via JavaScript
            console.log('No PHP-rendered content found, loading datasets via JavaScript');
            this.loadDatasets();
        }
    }

    /**
     * Attach event listeners to existing PHP-rendered dataset list
     */
    attachEventListenersToExisting() {
        // Event listeners are already set up by setupEventListeners()
        // The click handlers in main.js and dataset_list.php should handle this
        // Just ensure we have access to datasets for other operations
        console.log('Event listeners attached to PHP-rendered dataset list');
    }

    /**
     * Setup event listeners
     */
    setupEventListeners() {
        // Refresh datasets button
        const refreshBtn = document.getElementById('refreshDatasetsBtn');
        if (refreshBtn) {
            refreshBtn.addEventListener('click', async (e) => {
                e.preventDefault();
                const icon = refreshBtn.querySelector('i');
                if (icon) {
                    icon.classList.add('fa-spin');
                }
                refreshBtn.disabled = true;
                try {
                    await this.loadDatasets();
                    console.log('✅ Datasets refreshed');
                } catch (error) {
                    console.error('Error refreshing datasets:', error);
                } finally {
                    if (icon) {
                        icon.classList.remove('fa-spin');
                    }
                    refreshBtn.disabled = false;
                }
            });
        }

        // Dataset selection
        document.addEventListener('click', (e) => {
            if (e.target.closest('.dataset-link')) {
                e.preventDefault();
                const datasetLink = e.target.closest('.dataset-link');
                const datasetId = datasetLink.dataset?.datasetId;
                
                // Prevent duplicate clicks on the same dataset within 500ms
                if (datasetId && this.currentDataset?.id === datasetId && this.lastLoadTime && (Date.now() - this.lastLoadTime) < 500) {
                    console.log('⏭️ Ignoring rapid duplicate click on same dataset');
                    return;
                }
                
                this.handleDatasetSelection(datasetLink);
            }
        });

        // Double-click a folder to focus it (hide siblings); browser Back / focus bar restores all.
        document.addEventListener('dblclick', (e) => {
            const summary = e.target.closest('.folder-summary');
            if (!summary || !summary.closest('#folderSidebar')) return;
            e.preventDefault();
            const group = summary.closest('.folder-group');
            const folderId = (
                group?.getAttribute('data-folder-id') ||
                summary.querySelector('.folder-name')?.textContent ||
                ''
            ).trim();
            if (folderId) {
                this.focusFolder(folderId);
            }
        });

        // Suppress native <details> toggle on the second click of a double-click.
        document.addEventListener('click', (e) => {
            const summary = e.target.closest('.folder-summary');
            if (summary && summary.closest('#folderSidebar') && e.detail > 1) {
                e.preventDefault();
            }
        }, true);

        window.addEventListener('popstate', () => {
            const folder = this.getFolderFromUrl();
            if ((folder || null) === (this.focusedFolder || null)) return;
            this.focusedFolder = folder;
            if (this.datasets && (this.datasets.my || this.datasets.shared || this.datasets.team)) {
                this.renderDatasets();
            }
        });

        // Dataset actions
        document.addEventListener('click', (e) => {
            if (e.target.closest('[data-action="view"]')) {
                e.preventDefault();
                this.viewDataset(e.target.closest('[data-action="view"]').dataset.datasetId);
            }
            
            if (e.target.closest('[data-action="share"]')) {
                e.preventDefault();
                this.shareDataset(e.target.closest('[data-action="share"]').dataset.datasetId);
            }
            
            if (e.target.closest('[data-action="move-to-s3"]')) {
                e.preventDefault();
                const moveButton = e.target.closest('[data-action="move-to-s3"]');
                const moveId = moveButton.dataset.datasetId || moveButton.getAttribute('data-dataset-id');
                if (moveId) {
                    this.openS3Move(moveId);
                }
                return;
            }
            if (e.target.closest('[data-action="delete"]')) {
                e.preventDefault();
                const deleteButton = e.target.closest('[data-action="delete"]');
                const datasetId = deleteButton.dataset.datasetId || deleteButton.getAttribute('data-dataset-id');
                if (datasetId) {
                    this.deleteDataset(datasetId);
                } else {
                    console.error('Could not find dataset ID for delete button');
                }
            }
            
            if (e.target.closest('[data-action="copy-dashboard-link"]')) {
                e.preventDefault();
                const button = e.target.closest('[data-action="copy-dashboard-link"]');
                const datasetId = button.dataset.datasetId || button.getAttribute('data-dataset-id');
                const datasetUuid = button.dataset.datasetUuid || button.getAttribute('data-dataset-uuid');
                const datasetName = button.dataset.datasetName || button.getAttribute('data-dataset-name');
                const datasetServer = button.dataset.datasetServer || button.getAttribute('data-dataset-server');
                if (datasetId) {
                    this.copyDashboardLink(datasetId, {
                        uuid: datasetUuid,
                        name: datasetName,
                        server: datasetServer
                    });
                } else {
                    console.error('Could not find dataset ID for copy dashboard link button');
                }
            }
            
            if (e.target.closest('[data-action="open-dashboard-link"]')) {
                e.preventDefault();
                const button = e.target.closest('[data-action="open-dashboard-link"]');
                const datasetId = button.dataset.datasetId || button.getAttribute('data-dataset-id');
                const datasetUuid = button.dataset.datasetUuid || button.getAttribute('data-dataset-uuid');
                const datasetName = button.dataset.datasetName || button.getAttribute('data-dataset-name');
                const datasetServer = button.dataset.datasetServer || button.getAttribute('data-dataset-server');
                if (datasetId) {
                    this.openDashboardLink(datasetId, {
                        uuid: datasetUuid,
                        name: datasetName,
                        server: datasetServer
                    });
                } else {
                    console.error('Could not find dataset ID for open dashboard link button');
                }
            }

            // Folder focus chrome (back / copy link)
            const focusBack = e.target.closest('.folder-focus-back');
            if (focusBack && focusBack.closest('#folderSidebar')) {
                e.preventDefault();
                this.clearFolderFocus();
                return;
            }
            const focusCopy = e.target.closest('.folder-focus-copy');
            if (focusCopy && focusCopy.closest('#folderSidebar')) {
                e.preventDefault();
                this.copyFolderFocusLink(focusCopy);
                return;
            }

            if (e.target.closest('[data-action="add-files"]')) {
                e.preventDefault();
                const button = e.target.closest('[data-action="add-files"]');
                const datasetId = button.dataset.datasetId || button.getAttribute('data-dataset-id');
                const dataset = this.currentDatasetDetails
                    || (this.currentDataset?.id === datasetId || this.currentDataset?.uuid === datasetId ? this.currentDataset : null);
                if (dataset) {
                    this.startAddFilesToDataset(dataset);
                } else if (datasetId) {
                    this.startAddFilesToDataset({ uuid: datasetId, id: datasetId });
                }
            }
        });

        // Search functionality
        const searchInput = document.getElementById('datasetSearch');
        if (searchInput) {
            searchInput.addEventListener('input', (e) => {
                this.filterDatasets(e.target.value);
            });
        }

        // Sort functionality
        const sortSelect = document.getElementById('datasetSort');
        if (sortSelect) {
            sortSelect.addEventListener('change', (e) => {
                this.sortDatasets(e.target.value);
            });
        }
    }

    /**
     * Load datasets from server
     */
    async loadDatasets() {
        try {
            // Add cache-busting parameter to prevent stale data
            const cacheBuster = new Date().getTime();
            const response = await fetch(`${getApiBasePath()}/datasets.php?t=${cacheBuster}`, {
                cache: 'no-store',
                headers: {
                    'Cache-Control': 'no-cache, no-store, must-revalidate',
                    'Pragma': 'no-cache'
                }
            });
            
            // Get response text first to check for errors
            const responseText = await response.text();
            
            // Check if response is valid JSON
            let data;
            try {
                data = JSON.parse(responseText);
            } catch (jsonError) {
                console.error('Invalid JSON response:', responseText.substring(0, 200));
                console.error('JSON parse error:', jsonError);
                throw new Error('Invalid JSON response from server: ' + jsonError.message);
            }
            
            if (data.success) {
                // Handle the new structure: datasets.my, datasets.shared, datasets.team
                if (data.datasets && typeof data.datasets === 'object') {
                    // Flatten the datasets structure for easier access
                    this.datasets = {
                        my: data.datasets.my || [],
                        shared: data.datasets.shared || [],
                        team: data.datasets.team || []
                    };
                } else {
                    // Fallback for old structure
                    this.datasets = {
                        my: Array.isArray(data.datasets) ? data.datasets : [],
                        shared: [],
                        team: []
                    };
                }
                
                // Debug logging
                console.log('Datasets loaded:', {
                    my: this.datasets.my.length,
                    shared: this.datasets.shared.length,
                    team: this.datasets.team.length,
                    total: this.datasets.my.length + this.datasets.shared.length + this.datasets.team.length
                });
                
                // Log sample datasets from each category for debugging
                if (this.datasets.my.length > 0) {
                    console.log('First my dataset:', this.datasets.my[0]);
                }
                if (this.datasets.shared.length > 0) {
                    console.log('First shared dataset:', this.datasets.shared[0]);
                } else {
                    console.log('⚠️ No shared datasets found in response');
                }
                if (this.datasets.team.length > 0) {
                    console.log('First team dataset:', this.datasets.team[0]);
                } else {
                    console.log('⚠️ No team datasets found in response');
                }
                
                // Log full response structure for debugging
                if (this.datasets.shared.length === 0 && this.datasets.team.length === 0) {
                    console.log('Full API response structure:', {
                        has_datasets: !!data.datasets,
                        datasets_type: typeof data.datasets,
                        datasets_keys: data.datasets ? Object.keys(data.datasets) : [],
                        full_response: data
                    });
                }
                
                this.folders = data.folders || [];
                this.renderDatasets();
            } else {
                console.error('Failed to load datasets:', data.error);
                this.showError('Failed to load datasets: ' + (data.error || 'Unknown error'));
            }
        } catch (error) {
            console.error('Error loading datasets:', error);
            this.showError('Error loading datasets: ' + error.message);
        }
    }

    /**
     * Render datasets in the UI
     */
    renderDatasets() {
        // Try to find the dataset-list container
        let container = document.querySelector('.dataset-list');
        
        // Fallback: try to find the nav.panel-content or any container in the sidebar
        if (!container) {
            const sidebar = document.querySelector('#folderSidebar');
            if (sidebar) {
                container = sidebar.querySelector('nav.panel-content') || sidebar.querySelector('.panel-content');
            }
        }
        
        if (!container) {
            console.error('Dataset list container not found! Looked for .dataset-list, nav.panel-content, or .panel-content');
            // Try to create one
            const sidebar = document.querySelector('#folderSidebar');
            if (sidebar) {
                const nav = sidebar.querySelector('nav');
                if (nav) {
                    container = document.createElement('div');
                    container.className = 'dataset-list';
                    nav.innerHTML = '';
                    nav.appendChild(container);
                    console.log('Created dataset-list container');
                }
            }
        }
        
        if (!container) {
            console.error('Could not create or find dataset list container!');
            return;
        }
        
        console.log('Rendering datasets:', {
            my: this.datasets.my?.length || 0,
            shared: this.datasets.shared?.length || 0,
            team: this.datasets.team?.length || 0
        });

        // Group datasets by folder
        const groupedDatasets = this.groupDatasetsByFolder();
        
        let html = '';

        if (this.focusedFolder) {
            html += this.renderFolderFocusBar(this.focusedFolder);
        }
        
        // My Datasets
        html += this.renderDatasetGroup('My Datasets', groupedDatasets['my'], 'myDatasets');
        
        // Shared Datasets - Always show, even if empty
        html += this.renderDatasetGroup('Shared with Me', groupedDatasets['shared'], 'sharedDatasets');
        
        // Team Datasets - Always show, even if empty
        html += this.renderDatasetGroup('Team Datasets', groupedDatasets['team'], 'teamDatasets');

        if (this.focusedFolder && !html.includes('dataset-section')) {
            html += `<p class="text-muted px-2">No datasets found in this folder.</p>`;
        }
        
        container.innerHTML = html;
        
        // Initialize Bootstrap collapse components and set up arrow icon updates
        setTimeout(() => {
            // Set up collapse event listeners for arrow icon updates
            container.querySelectorAll('.collapse').forEach(collapseEl => {
                const collapseId = collapseEl.id;
                const arrowIcon = document.getElementById(`arrow-${collapseId}`);
                
                if (arrowIcon && typeof bootstrap !== 'undefined') {
                    // Update arrow when section expands/collapses
                    collapseEl.addEventListener('show.bs.collapse', () => {
                        arrowIcon.textContent = '▼'; // Down arrow when expanded
                        arrowIcon.classList.add('open');
                    });
                    
                    collapseEl.addEventListener('hide.bs.collapse', () => {
                        arrowIcon.textContent = '▶'; // Right arrow when collapsed
                        arrowIcon.classList.remove('open');
                    });
                    
                    // If section starts expanded (has 'show' class), update arrow immediately
                    if (collapseEl.classList.contains('show')) {
                        arrowIcon.textContent = '▼';
                        arrowIcon.classList.add('open');
                    }
                }
            });
        }, 50);
        
        // Attach event listeners after rendering
        this.attachDatasetEventListeners();
    }
    
    /**
     * Attach event listeners for dataset interactions
     * Uses event delegation to handle dynamically rendered elements
     */
    attachDatasetEventListeners() {
        // Use event delegation on the container to handle dynamically added elements
        const container = document.querySelector('.dataset-list');
        if (!container) return;
        
        // Remove existing listeners if any (by checking for a data attribute)
        if (container.dataset.listenersAttached === 'true') {
            return; // Already attached
        }
        container.dataset.listenersAttached = 'true';
        
        // Handle dataset clicks using event delegation
        container.addEventListener('click', async (e) => {
            const link = e.target.closest('.dataset-link');
            if (link) {
                e.preventDefault();
                
                const datasetId = link.getAttribute('data-dataset-id');
                const datasetName = link.getAttribute('data-dataset-name');
                const datasetUuid = link.getAttribute('data-dataset-uuid');
                const datasetServer = link.getAttribute('data-dataset-server');
                
                console.log('Dataset clicked:', { datasetId, datasetName, datasetUuid, datasetServer });
                
                // Prevent duplicate processing
                if (this.isSelectingDataset && this.currentDataset?.id === datasetId) {
                    console.log('⏭️ Already selecting this dataset, skipping duplicate click');
                    return;
                }
                
                // Show immediate loading state in right column to prevent flashing
                const detailsContainer = document.getElementById('datasetDetails');
                if (detailsContainer) {
                    detailsContainer.innerHTML = `
                        <div class="text-center">
                            <div class="spinner-border text-primary" role="status">
                                <span class="visually-hidden">Loading...</span>
                            </div>
                            <p class="mt-2">Loading ${datasetName}...</p>
                        </div>
                    `;
                }
                
                // Show immediate loading state in middle column (dashboard area)
                const viewerContainer = document.getElementById('viewerContainer');
                if (viewerContainer) {
                    viewerContainer.innerHTML = `
                        <div class="text-center">
                            <div class="spinner-border text-primary" role="status">
                                <span class="visually-hidden">Loading...</span>
                            </div>
                            <h5 class="mt-3">Loading Dashboard</h5>
                            <p class="text-muted">Preparing visualization for ${datasetName}</p>
                        </div>
                    `;
                }
                
                // Update active state
                document.querySelectorAll('.dataset-link').forEach((l) => {
                    l.classList.remove('active');
                });
                link.classList.add('active');
                
                // Validate required fields
                if (!datasetUuid) {
                    console.error('Dataset UUID is missing! Cannot load dashboard.');
                    alert('Error: Dataset UUID is missing. Please contact support.');
                    return;
                }
                
                // Create a dataset link element to pass to handleDatasetSelection
                // This consolidates all logic in one place to prevent flashing
                const fakeLink = {
                    dataset: {
                        datasetId: datasetId,
                        datasetName: datasetName,
                        datasetUuid: datasetUuid,
                        datasetServer: datasetServer
                    }
                };
                this.handleDatasetSelection(fakeLink);
            }
            
            // Handle retry conversion button using event delegation
            const retryButton = e.target.closest('.retry-conversion-btn');
            if (retryButton) {
                e.stopPropagation(); // Prevent dataset selection
                
                const datasetUuid = retryButton.getAttribute('data-dataset-uuid');
                const datasetName = retryButton.getAttribute('data-dataset-name');
                
                if (datasetUuid) {
                    this.retryConversion(datasetUuid, datasetName, retryButton);
                }
                return;
            }
            
            // Handle dataset files toggle using event delegation
            const toggleButton = e.target.closest('.dataset-files-toggle');
            if (toggleButton) {
                e.stopPropagation(); // Prevent dataset selection
                
                const datasetUuid = toggleButton.getAttribute('data-dataset-uuid');
                const filesContainer = document.getElementById('files-' + datasetUuid);
                
                if (!filesContainer) return;
                
                const isExpanded = filesContainer.style.display !== 'none';
                
                if (isExpanded) {
                    // Collapse
                    filesContainer.style.display = 'none';
                    toggleButton.classList.remove('expanded');
                    const chevron = toggleButton.querySelector('i');
                    if (chevron) {
                        chevron.style.transform = 'rotate(0deg)';
                    }
                } else {
                    // Expand
                    filesContainer.style.display = 'block';
                    toggleButton.classList.add('expanded');
                    const chevron = toggleButton.querySelector('i');
                    if (chevron) {
                        chevron.style.transform = 'rotate(90deg)';
                    }
                    
                    // Load files if not already loaded
                    const content = filesContainer.querySelector('.dataset-files-content');
                    if (content && (content.innerHTML.includes('Loading files') || content.innerHTML.trim() === '')) {
                        // Try to get dataset details from the dataset item element
                        const datasetItem = toggleButton.closest('.dataset-item');
                        let dataset = null;
                        
                        // Get dataset details from currentDataset if available
                        if (this.currentDataset?.details && 
                            (this.currentDataset.uuid === datasetUuid || this.currentDataset.id === datasetUuid)) {
                            dataset = this.currentDataset.details;
                        } else if (datasetItem) {
                            // Try to get dataset ID from the dataset item
                            const datasetId = datasetItem.getAttribute('data-dataset-id');
                            if (datasetId) {
                                try {
                                    const datasetResponse = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetId}`);
                                    if (datasetResponse.ok) {
                                        const datasetData = await datasetResponse.json();
                                        if (datasetData.success) {
                                            dataset = datasetData.dataset;
                                        }
                                    }
                                } catch (error) {
                                    console.warn('Could not fetch dataset details for permission check:', error);
                                }
                            }
                        }
                        
                        this.loadDatasetFilesIntoContainer(datasetUuid, content, dataset);
                    }
                }
            }
        });
    }

    /**
     * Group datasets by folder
     * Returns datasets grouped by folder_uuid for each category (my, shared, team)
     */
    groupDatasetsByFolder() {
        const result = {
            'my': { folders: {}, root: [] },
            'shared': { folders: {}, root: [] },
            'team': { folders: {}, root: [] }
        };

        // Process each category
        ['my', 'shared', 'team'].forEach(category => {
            const datasets = this.datasets[category] || [];
            
            datasets.forEach(dataset => {
                if (!dataset) return;
                
                // Same resolution as Mongo/API: folder_uuid | folder | metadata.*
                let folderUuid = dataset.folder_uuid || dataset.folder ||
                                   (dataset.metadata && (dataset.metadata.folder_uuid || dataset.metadata.folder)) ||
                                   null;
                if (folderUuid !== null && folderUuid !== undefined) {
                    folderUuid = String(folderUuid).trim();
                    if (folderUuid === '') folderUuid = null;
                }
                
                // Normalize empty/null values - treat as root level
                if (folderUuid === null || folderUuid === '' || 
                    folderUuid === 'No_Folder_Selected' || folderUuid === 'root') {
                    result[category].root.push(dataset);
                } else {
                    // Group by folder_uuid
                    if (!result[category].folders[folderUuid]) {
                        result[category].folders[folderUuid] = [];
                    }
                    result[category].folders[folderUuid].push(dataset);
                }
            });
        });

        return result;
    }

    /**
     * Render a dataset group with folder support
     */
    renderDatasetGroup(title, groupedData, id) {
        // groupedData is { folders: {}, root: [] }
        let rootDatasets = groupedData.root || [];
        let folders = { ...(groupedData.folders || {}) };

        // Focused folder mode: hide root siblings and other folders at this level.
        if (this.focusedFolder) {
            rootDatasets = [];
            const focusedDatasets = folders[this.focusedFolder] || [];
            folders = focusedDatasets.length ? { [this.focusedFolder]: focusedDatasets } : {};
        }

        const totalCount = rootDatasets.length + Object.values(folders).reduce((sum, arr) => sum + arr.length, 0);

        // In focus mode, skip empty sections entirely.
        if (this.focusedFolder && totalCount === 0) {
            return '';
        }

        if (totalCount === 0) {
            console.log(`No datasets to render for ${title} (id: ${id})`);
            // Still show the section, but expanded on first load so user knows it's empty
            return `
                <div class="dataset-section">
                    <a class="nav-link" data-bs-toggle="collapse" data-bs-target="#${id}">
                        <span class="arrow-icon" id="arrow-${id}">▼</span>${title} (0)
                    </a>
                    <div class="collapse show ps-4 w-100" id="${id}" data-bs-parent=".dataset-list">
                        <p class="text-muted">No datasets found.</p>
                    </div>
                </div>
            `;
        }

        let html = `
            <div class="dataset-section">
                <a class="nav-link" data-bs-toggle="collapse" data-bs-target="#${id}">
                    <span class="arrow-icon" id="arrow-${id}">▼</span>${title} (${totalCount})
                </a>
                <div class="collapse show ps-4 w-100" id="${id}" data-bs-parent=".dataset-list">
        `;

        // Render root level datasets (no folder)
        rootDatasets.forEach((dataset, index) => {
            if (!dataset) {
                console.warn(`Root dataset at index ${index} is null or undefined`);
                return;
            }
            html += `<div class="dataset-item" data-dataset-id="${dataset.id || dataset.uuid || 'unknown'}">`;
            html += this.renderDatasetItem(dataset);
            html += `</div>`;
        });

        // Render folder groups
        Object.keys(folders).forEach(folderUuid => {
            const folderDatasets = folders[folderUuid];
            if (!folderDatasets || folderDatasets.length === 0) return;

            html += `
                <div class="folder-group" data-folder-id="${this.escapeHtml(folderUuid)}">
                    <details class="folder-details" open>
                        <summary class="folder-summary" title="Double-click to focus this folder">
                            <span class="arrow-icon">&#9656;</span>
                            <span class="folder-name">${this.escapeHtml(folderUuid)}</span>
                            <span class="badge bg-secondary ms-2">${folderDatasets.length}</span>
                        </summary>
                        <ul class="nested folder-datasets">
            `;

            folderDatasets.forEach((dataset, index) => {
                if (!dataset) {
                    console.warn(`Folder dataset at index ${index} is null or undefined`);
                    return;
                }
                html += `<li class="dataset-item" data-dataset-id="${dataset.id || dataset.uuid || 'unknown'}">`;
                html += this.renderDatasetItem(dataset);
                html += `</li>`;
            });

            html += `
                        </ul>
                    </details>
                </div>
            `;
        });

        html += `
                </div>
            </div>
        `;

        return html;
    }

    getFolderFromUrl() {
        try {
            const folder = new URLSearchParams(window.location.search).get('folder');
            return folder && folder.trim() ? folder.trim() : null;
        } catch (e) {
            return null;
        }
    }

    getFolderFocusUrl(folderId) {
        const url = new URL(window.location.href);
        if (folderId) {
            url.searchParams.set('folder', folderId);
        } else {
            url.searchParams.delete('folder');
        }
        return url.toString();
    }

    syncFolderUrl(folderId, { replace = false } = {}) {
        const url = this.getFolderFocusUrl(folderId);
        const state = { ...(history.state || {}), folder: folderId || null };
        if (replace) {
            history.replaceState(state, '', url);
        } else {
            history.pushState(state, '', url);
        }
    }

    focusFolder(folderId, { updateHistory = true } = {}) {
        const next = (folderId || '').trim();
        if (!next) return;
        if (this.focusedFolder === next) {
            // Already focused — still ensure URL is correct for sharing.
            if (updateHistory) this.syncFolderUrl(next, { replace: true });
            return;
        }
        this.focusedFolder = next;
        if (updateHistory) this.syncFolderUrl(next);
        if (this.hasLoadedDatasetGroups()) {
            this.renderDatasets();
        } else {
            // PHP-rendered sidebar before API refresh — filter in place.
            this.filterPhpSidebarToFolder(next);
        }
    }

    clearFolderFocus({ updateHistory = true } = {}) {
        if (!this.focusedFolder) return;
        this.focusedFolder = null;
        if (updateHistory) this.syncFolderUrl(null);
        if (this.hasLoadedDatasetGroups()) {
            this.renderDatasets();
        } else {
            this.clearPhpSidebarFolderFilter();
        }
    }

    hasLoadedDatasetGroups() {
        return this.datasets && typeof this.datasets === 'object' && !Array.isArray(this.datasets);
    }

    filterPhpSidebarToFolder(folderId) {
        const container = document.querySelector('#folderSidebar .dataset-list') || document.querySelector('.dataset-list');
        if (!container) return;

        let bar = container.querySelector('.folder-focus-bar');
        if (!bar) {
            container.insertAdjacentHTML('afterbegin', this.renderFolderFocusBar(folderId));
        } else {
            const name = bar.querySelector('.folder-focus-name');
            if (name) {
                name.textContent = folderId;
                name.setAttribute('title', folderId);
            }
        }

        container.querySelectorAll(':scope > .dataset-section .dataset-item').forEach((item) => {
            if (!item.closest('.folder-group')) {
                item.style.display = 'none';
            }
        });
        container.querySelectorAll('.folder-group').forEach((group) => {
            const id = (group.getAttribute('data-folder-id') || '').trim();
            group.style.display = id === folderId ? '' : 'none';
        });
    }

    clearPhpSidebarFolderFilter() {
        const container = document.querySelector('#folderSidebar .dataset-list') || document.querySelector('.dataset-list');
        if (!container) return;
        container.querySelector('.folder-focus-bar')?.remove();
        container.querySelectorAll('.dataset-item, .folder-group').forEach((el) => {
            el.style.display = '';
        });
    }

    renderFolderFocusBar(folderId) {
        return `
            <div class="folder-focus-bar" role="navigation" aria-label="Focused folder">
                <button type="button" class="folder-focus-back" title="Back to all folders" aria-label="Back to all folders">
                    <i class="fas fa-arrow-left" aria-hidden="true"></i>
                </button>
                <span class="folder-focus-name" title="${this.escapeHtml(folderId)}">${this.escapeHtml(folderId)}</span>
                <button type="button" class="folder-focus-copy" title="Copy link to this folder" aria-label="Copy folder link">
                    <i class="fas fa-link" aria-hidden="true"></i>
                </button>
            </div>
        `;
    }

    async copyFolderFocusLink(buttonEl) {
        const text = this.getFolderFocusUrl(this.focusedFolder);
        const original = buttonEl.innerHTML;
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
            } else {
                const input = document.createElement('textarea');
                input.value = text;
                document.body.appendChild(input);
                input.select();
                document.execCommand('copy');
                input.remove();
            }
            buttonEl.innerHTML = '<i class="fas fa-check" aria-hidden="true"></i>';
            setTimeout(() => {
                buttonEl.innerHTML = original;
            }, 1500);
        } catch (error) {
            console.error('Failed to copy folder link:', error);
            alert('Failed to copy link. Please copy it from the address bar.');
        }
    }

    /**
     * Escape HTML to prevent XSS
     */
    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    getRemoteLinkSchemes() {
        // Keep this list centralized so new remote sources can be enabled in one place.
        return ['s3://', 'http://', 'https://', 'pelican://'];
    }

    isRemoteLinkedDataset(link) {
        const normalizedLink = (link || '').trim().toLowerCase();
        if (!normalizedLink) return false;
        if (normalizedLink.includes('google.com')) return false;
        return this.getRemoteLinkSchemes().some((scheme) => normalizedLink.startsWith(scheme));
    }

    isModVisusHttpLink(link) {
        const normalizedLink = (link || '').trim().toLowerCase();
        return (
            (normalizedLink.startsWith('http://') || normalizedLink.startsWith('https://')) &&
            normalizedLink.includes('mod_visus')
        );
    }

    resolveDatasetConnection(dataset = {}) {
        const link = dataset.google_drive_link || dataset.download_url || dataset.viewer_url || '';
        const sensor = String(dataset.sensor || '').trim().toUpperCase();
        const hasLocal = dataset.has_local_files === true;
        const explicitServer = String(dataset.server || '').trim().toLowerCase() === 'true';
        const isRemote = !hasLocal && (explicitServer || this.isRemoteLinkedDataset(link));
        const datasetServer = isRemote ? 'true' : 'false';
        // Keep legacy behavior only for mod_visus HTTP IDX links.
        const useRemoteLinkAsUuid = sensor === 'IDX' && this.isModVisusHttpLink(link);
        const effectiveUuid = useRemoteLinkAsUuid ? link : (dataset.uuid || dataset.id || '');
        return { datasetServer, effectiveUuid, link };
    }

    /**
     * Render a single dataset item
     */
    renderDatasetItem(dataset) {
        // Defensive checks for required fields
        if (!dataset) {
            console.error('renderDatasetItem: dataset is null or undefined');
            return '';
        }
        
        const datasetId = dataset.id || dataset.uuid || 'unknown';
        const datasetName = dataset.name || 'Unnamed Dataset';
        const datasetUuid = dataset.uuid || dataset.id || '';
        const status = dataset.status || 'unknown';
        const sensor = dataset.sensor || 'Unknown';
        
        const { datasetServer, effectiveUuid } = this.resolveDatasetConnection(dataset);
        
        const statusColor = this.getStatusColor(status);
        const fileIcon = this.getDatasetListIcon(dataset);
        
        // Determine if retry button should be shown
        // Show retry for: failed, conversion failed, or any status containing "failed" or "error"
        const showRetry = status && (
            status.toLowerCase().includes('failed') || 
            status.toLowerCase().includes('error') ||
            status === 'conversion failed'
        );
        
        return `
                <div class="dataset-header">
                    <button type="button" class="dataset-files-toggle" data-dataset-uuid="${datasetUuid}"
                            title="Show files in dataset" aria-label="Expand file list">
                        <i class="fas fa-chevron-right" aria-hidden="true"></i>
                    </button>
                    <a class="nav-link dataset-link" href="javascript:void(0)" 
                       data-dataset-id="${datasetId}"
                       data-dataset-name="${datasetName}"
                       data-dataset-uuid="${effectiveUuid}"
                       data-dataset-server="${datasetServer}"
                       title="${this.escapeHtml(datasetName)}">
                        <i class="${fileIcon} dataset-row-icon" aria-hidden="true"></i>
                        <span class="dataset-name">${datasetName}</span>
                    </a>
                    <span class="dataset-row-badge badge bg-${statusColor}">${status}</span>
                    ${showRetry ? `
                        <button class="btn btn-sm btn-warning retry-conversion-btn flex-shrink-0"
                                data-dataset-uuid="${datasetUuid}"
                                data-dataset-name="${datasetName}"
                                title="Retry conversion">
                            Retry
                        </button>
                    ` : ''}
                </div>
                <div class="dataset-files" id="files-${datasetUuid}" style="display: none;">
                    <div class="dataset-files-content">
                        <p class="text-muted small">Loading files...</p>
                    </div>
                </div>
        `;
    }

    /**
     * Load dataset files structure into a specific container
     */
    async loadDatasetFilesIntoContainer(datasetUuid, container, dataset = null) {
        if (!datasetUuid || !container) {
            return;
        }

        // Show loading state
        container.innerHTML = `
            <div class="text-center py-2">
                <div class="spinner-border spinner-border-sm text-primary" role="status">
                    <span class="visually-hidden">Loading...</span>
                </div>
            </div>
        `;

        try {
            // Get dataset details if not provided to check download permissions
            if (!dataset) {
                try {
                    const datasetResponse = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetUuid}`);
                    if (datasetResponse.ok) {
                        const datasetData = await datasetResponse.json();
                        if (datasetData.success) {
                            dataset = datasetData.dataset;
                        }
                    }
                } catch (error) {
                    console.warn('Could not fetch dataset details for permission check:', error);
                }
            }

            const response = await fetch(`${getApiBasePath()}/dataset-files.php?dataset_uuid=${datasetUuid}`);
            const data = await response.json();

            console.log('Dataset files API response:', data);

            if (data.success) {
                let html = '';
                if (dataset && !(await this.canDownloadDataset(dataset))) {
                    html += `
                        <div class="alert alert-info small mb-2 py-1">
                            <i class="fas fa-eye me-1"></i>
                            View-only: team members can browse files and use dashboards.
                            Download/export is limited to ${dataset?.is_downloadable === 'only owner' ? 'the owner' : dataset?.is_downloadable === 'only team' ? 'team members' : 'authorized users'}.
                        </div>
                    `;
                }
                html += this.renderDatasetFilesInline(data, datasetUuid);
                container.innerHTML = html;
                
                // Attach click handlers for clickable files
                this.attachFileClickHandlers(container, datasetUuid);
            } else {
                console.error('Failed to load files:', data.error);
                container.innerHTML = `<p class="text-muted small">${data.error || 'Failed to load files'}</p>`;
            }
        } catch (error) {
            console.error('Error loading dataset files:', error);
            container.innerHTML = `<p class="text-muted small">Error loading files: ${error.message}</p>`;
        }
    }

    /**
     * Load dataset files structure (legacy method for separate files section)
     */
    async loadDatasetFiles(datasetUuid) {
        if (!datasetUuid) {
            return;
        }

        const filesContainer = document.getElementById('datasetFiles');
        if (!filesContainer) {
            return;
        }

        // Show loading state
        filesContainer.innerHTML = `
            <div class="text-center py-2">
                <div class="spinner-border spinner-border-sm text-primary" role="status">
                    <span class="visually-hidden">Loading...</span>
                </div>
            </div>
        `;

        try {
            // Get dataset details to check download permissions
            let dataset = this.currentDataset?.details || null;
            if (!dataset) {
                try {
                    const datasetResponse = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetUuid}`);
                    if (datasetResponse.ok) {
                        const datasetData = await datasetResponse.json();
                        if (datasetData.success) {
                            dataset = datasetData.dataset;
                        }
                    }
                } catch (error) {
                    console.warn('Could not fetch dataset details for permission check:', error);
                }
            }

            const response = await fetch(`${getApiBasePath()}/dataset-files.php?dataset_uuid=${datasetUuid}`);
            const data = await response.json();

            if (data.success) {
                if (dataset && !(await this.canDownloadDataset(dataset))) {
                    filesContainer.innerHTML = `
                        <div class="alert alert-info small mb-2 py-1">
                            <i class="fas fa-eye me-1"></i>
                            View-only: browse and dashboards allowed; download/export restricted.
                        </div>
                    `;
                }
                this.displayDatasetFiles(data);
            } else {
                filesContainer.innerHTML = `<p class="text-muted small">${data.error || 'Failed to load files'}</p>`;
            }
        } catch (error) {
            console.error('Error loading dataset files:', error);
            filesContainer.innerHTML = `<p class="text-muted small">Error loading files</p>`;
        }
    }

    /**
     * Attach click handlers for clickable files
     */
    attachFileClickHandlers(container, datasetUuid) {
        const clickableFiles = container.querySelectorAll('.clickable-file');
        clickableFiles.forEach(fileItem => {
            fileItem.addEventListener('click', async (e) => {
                e.stopPropagation();
                const filePath = fileItem.getAttribute('data-file-path');
                const fileName = fileItem.getAttribute('data-file-name');
                const fileType = fileItem.getAttribute('data-file-type');
                
                // Get directory from data attribute (set during rendering)
                const directory = fileItem.getAttribute('data-directory') || 'upload';
                
                if (fileType === 'text') {
                    await this.displayTextFile(datasetUuid, filePath, fileName, directory);
                } else if (fileType === 'image') {
                    await this.displayImageFile(datasetUuid, filePath, fileName, directory);
                }
            });
        });
    }

    /**
     * Try to parse JSON (handles BOM, NaN/Infinity tokens, double-encoded JSON strings).
     * @returns {object|array|string|number|boolean|null|undefined} parsed value, or undefined
     */
    tryParseJsonLoose(raw) {
        if (raw == null) return undefined;
        let text = String(raw).replace(/^\uFEFF/, '').trim();
        if (!text) return undefined;

        const attempts = [
            (t) => t,
            (t) => t.replace(/\bNaN\b/g, 'null')
                .replace(/\b-Infinity\b/g, 'null')
                .replace(/\bInfinity\b/g, 'null'),
        ];

        for (const transform of attempts) {
            for (let depth = 0; depth < 3; depth++) {
                try {
                    const value = JSON.parse(transform(text));
                    if (typeof value === 'string') {
                        const inner = value.trim();
                        if (
                            (inner.startsWith('{') && inner.endsWith('}')) ||
                            (inner.startsWith('[') && inner.endsWith(']'))
                        ) {
                            text = inner;
                            continue;
                        }
                    }
                    return value;
                } catch (e) {
                    break;
                }
            }
        }
        return undefined;
    }

    /**
     * Best-effort pretty printer when JSON.parse fails (minified scientific exports).
     */
    prettyPrintJsonLoose(raw) {
        const text = String(raw).replace(/^\uFEFF/, '').trim();
        if (!text) return '';

        let out = '';
        let indent = 0;
        const step = '  ';
        let inString = false;
        let escape = false;

        const pushIndent = () => {
            out += '\n' + step.repeat(Math.max(0, indent));
        };

        for (let i = 0; i < text.length; i++) {
            const c = text[i];

            if (inString) {
                out += c;
                if (escape) {
                    escape = false;
                } else if (c === '\\') {
                    escape = true;
                } else if (c === '"') {
                    inString = false;
                }
                continue;
            }

            if (c === '"') {
                inString = true;
                out += c;
                continue;
            }

            if (c === '{' || c === '[') {
                out += c;
                indent += 1;
                pushIndent();
                continue;
            }

            if (c === '}' || c === ']') {
                indent = Math.max(0, indent - 1);
                pushIndent();
                out += c;
                continue;
            }

            if (c === ',') {
                out += ',';
                pushIndent();
                continue;
            }

            if (c === ':') {
                out += ': ';
                continue;
            }

            if (c === ' ' || c === '\n' || c === '\r' || c === '\t') {
                continue;
            }

            out += c;
        }

        return out.trim();
    }

    /**
     * Format file text for display (pretty JSON when applicable).
     */
    formatTextFileContent(content, fileName, mimeType = '') {
        const name = (fileName || '').toLowerCase();
        const isJson = name.endsWith('.json') || mimeType === 'application/json';
        const raw = content == null ? '' : String(content);
        const maxChars = 8_000_000;
        const truncated = raw.length > maxChars;
        const source = truncated ? raw.slice(0, maxChars) : raw;

        if (isJson) {
            const parsed = this.tryParseJsonLoose(source);
            let formatted;
            let mode = 'pretty';
            if (parsed !== undefined) {
                formatted = JSON.stringify(parsed, null, 2);
            } else {
                formatted = this.prettyPrintJsonLoose(source);
                mode = 'formatted';
            }
            return {
                isJson: true,
                mode,
                truncated,
                formatted,
                html: `<pre class="file-text-content json-pretty-print p-3 rounded mb-0" data-json-mode="${mode}"><code class="json-code">${this.escapeHtml(formatted)}</code></pre>`,
            };
        }

        return {
            isJson: false,
            mode: 'text',
            truncated,
            formatted: source,
            html: `<pre class="file-text-content p-3 rounded mb-0" style="white-space: pre-wrap; word-wrap: break-word;"><code>${this.escapeHtml(source)}</code></pre>`,
        };
    }

    buildFileViewerShell(fileName, bodyHtml, extraToolbarHtml = '') {
        return `
            <div class="container-fluid p-4 file-viewer-shell">
                <div class="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
                    <h5 class="mb-0"><i class="fas fa-file-alt me-2"></i>${this.escapeHtml(fileName)}</h5>
                    <div class="d-flex align-items-center gap-2">
                        ${extraToolbarHtml}
                        <button type="button" class="btn btn-sm btn-outline-secondary" onclick="window.datasetManager.clearFileView()">
                            <i class="fas fa-times"></i> Close
                        </button>
                    </div>
                </div>
                ${bodyHtml}
            </div>
        `;
    }

    copyFileViewText() {
        const code = document.querySelector('.file-viewer-shell .json-code, .file-viewer-shell .file-text-content code');
        if (!code || !navigator.clipboard) {
            return;
        }
        const text = code.textContent || '';
        navigator.clipboard.writeText(text).then(() => {
            const btn = document.querySelector('.file-viewer-shell .json-copy-btn');
            if (btn) {
                const prev = btn.innerHTML;
                btn.innerHTML = '<i class="fas fa-check"></i> Copied';
                setTimeout(() => { btn.innerHTML = prev; }, 1500);
            }
        }).catch((err) => console.warn('Copy failed:', err));
    }

    /**
     * Display text file content in center panel
     */
    async displayTextFile(datasetUuid, filePath, fileName, directory) {
        const viewerContainer = document.getElementById('viewerContainer');
        if (!viewerContainer) {
            console.error('Viewer container not found');
            return;
        }

        // Show loading state
        viewerContainer.innerHTML = `
            <div class="container-fluid p-4">
                <div class="d-flex justify-content-between align-items-center mb-3">
                    <h5><i class="fas fa-file-alt me-2"></i>${this.escapeHtml(fileName)}</h5>
                    <button class="btn btn-sm btn-outline-secondary" onclick="window.datasetManager.clearFileView()">
                        <i class="fas fa-times"></i> Close
                    </button>
                </div>
                <div class="text-center py-5">
                    <div class="spinner-border text-primary" role="status">
                        <span class="visually-hidden">Loading...</span>
                    </div>
                </div>
            </div>
        `;

        try {
            const response = await fetch(`${getApiBasePath()}/dataset-file-content.php?dataset_uuid=${encodeURIComponent(datasetUuid)}&file_path=${encodeURIComponent(filePath)}&directory=${encodeURIComponent(directory)}`);
            const data = await response.json();

            if (data.success && data.type === 'text') {
                const formatted = this.formatTextFileContent(
                    data.content,
                    fileName,
                    data.mime_type || ''
                );
                const toolbar = formatted.isJson ? `
                    <span class="badge bg-secondary">${formatted.mode === 'pretty' ? 'Pretty JSON' : 'Formatted JSON'}</span>
                    <button type="button" class="btn btn-sm btn-outline-secondary json-copy-btn"
                            onclick="window.datasetManager.copyFileViewText()" title="Copy to clipboard">
                        <i class="fas fa-copy"></i> Copy
                    </button>
                ` : '';
                const truncateNote = formatted.truncated
                    ? '<div class="alert alert-warning py-2 small mb-2">File is very large; showing the first portion only.</div>'
                    : '';
                const bodyHtml = `
                    ${truncateNote}
                    <div class="file-content-viewer" style="max-height: calc(100vh - 200px); overflow: auto;">
                        ${formatted.html}
                    </div>
                `;
                viewerContainer.innerHTML = this.buildFileViewerShell(fileName, bodyHtml, toolbar);
            } else {
                viewerContainer.innerHTML = `
                    <div class="container-fluid p-4">
                        <div class="alert alert-danger">
                            <i class="fas fa-exclamation-triangle me-2"></i>
                            Failed to load file: ${data.error || 'Unknown error'}
                        </div>
                    </div>
                `;
            }
        } catch (error) {
            console.error('Error loading text file:', error);
            viewerContainer.innerHTML = `
                <div class="container-fluid p-4">
                    <div class="alert alert-danger">
                        <i class="fas fa-exclamation-triangle me-2"></i>
                        Error loading file: ${error.message}
                    </div>
                </div>
            `;
        }
    }

    /**
     * Display image file in center panel
     */
    async displayImageFile(datasetUuid, filePath, fileName, directory) {
        const viewerContainer = document.getElementById('viewerContainer');
        if (!viewerContainer) {
            console.error('Viewer container not found');
            return;
        }

        // Show loading state
        viewerContainer.innerHTML = `
            <div class="container-fluid p-4">
                <div class="d-flex justify-content-between align-items-center mb-3">
                    <h5><i class="fas fa-image me-2"></i>${this.escapeHtml(fileName)}</h5>
                    <button class="btn btn-sm btn-outline-secondary" onclick="window.datasetManager.clearFileView()">
                        <i class="fas fa-times"></i> Close
                    </button>
                </div>
                <div class="text-center py-5">
                    <div class="spinner-border text-primary" role="status">
                        <span class="visually-hidden">Loading...</span>
                    </div>
                </div>
            </div>
        `;

        try {
            const response = await fetch(`${getApiBasePath()}/dataset-file-content.php?dataset_uuid=${encodeURIComponent(datasetUuid)}&file_path=${encodeURIComponent(filePath)}&directory=${encodeURIComponent(directory)}`);
            const data = await response.json();

            if (data.success && data.type === 'image') {
                // Build full URL for image
                const imageUrl = `${getApiBasePath()}/dataset-file-serve.php?dataset_uuid=${encodeURIComponent(datasetUuid)}&file_path=${encodeURIComponent(filePath)}&directory=${encodeURIComponent(directory)}`;
                
                viewerContainer.innerHTML = `
                    <div class="container-fluid p-4">
                        <div class="d-flex justify-content-between align-items-center mb-3">
                            <h5><i class="fas fa-image me-2"></i>${this.escapeHtml(fileName)}</h5>
                            <button class="btn btn-sm btn-outline-secondary" onclick="window.datasetManager.clearFileView()">
                                <i class="fas fa-times"></i> Close
                            </button>
                        </div>
                        <div class="image-viewer text-center" style="max-height: calc(100vh - 200px); overflow-y: auto;">
                            <img src="${imageUrl}" 
                                 alt="${this.escapeHtml(fileName)}" 
                                 class="img-fluid" 
                                 style="max-width: 100%; height: auto;"
                                 onerror="this.parentElement.innerHTML='<div class=\\'alert alert-danger\\'><i class=\\'fas fa-exclamation-triangle me-2\\'></i>Failed to load image</div>'">
                        </div>
                    </div>
                `;
            } else {
                viewerContainer.innerHTML = `
                    <div class="container-fluid p-4">
                        <div class="alert alert-danger">
                            <i class="fas fa-exclamation-triangle me-2"></i>
                            Failed to load image: ${data.error || 'Unknown error'}
                        </div>
                    </div>
                `;
            }
        } catch (error) {
            console.error('Error loading image file:', error);
            viewerContainer.innerHTML = `
                <div class="container-fluid p-4">
                    <div class="alert alert-danger">
                        <i class="fas fa-exclamation-triangle me-2"></i>
                        Error loading image: ${error.message}
                    </div>
                </div>
            `;
        }
    }

    /**
     * Clear file view and restore default content
     */
    clearFileView() {
        const viewerContainer = document.getElementById('viewerContainer');
        if (viewerContainer && window.viewerManager) {
            // Restore the default welcome screen or current dashboard
            if (window.viewerManager.currentDashboard) {
                window.viewerManager.loadDashboard(window.viewerManager.currentDashboard);
            } else {
                // Load welcome screen
                fetch(`${getApiBasePath()}/../includes/dashboard_loader.php`)
                    .then(response => response.text())
                    .then(html => {
                        viewerContainer.innerHTML = html;
                    })
                    .catch(error => {
                        console.error('Error loading welcome screen:', error);
                        viewerContainer.innerHTML = '<p>Select a dataset to view</p>';
                    });
            }
        }
    }

    /**
     * Render dataset files inline (for dataset list integration)
     * Shows upload and converted directories separately
     */
    renderDatasetFilesInline(data, datasetUuid = null) {
        let html = '<div class="dataset-files-sections">';
        let hasFiles = false;
        
        // Upload directory section
        // Show section if directory exists, even if empty (user can see the structure)
        if (data.directories.upload.exists) {
            hasFiles = true;
            const uploadId = 'upload-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);
            html += '<div class="file-directory-section mb-2">';
            html += `<button class="dataset-file-toggle" data-bs-toggle="collapse" data-bs-target="#${uploadId}" style="background: none; border: none; color: var(--fg-color); cursor: pointer; padding: 0.25rem 0.5rem; display: flex; align-items: center; width: 100%; font-weight: 500;">`;
            html += `<i class="fas fa-chevron-right me-2 file-chevron" style="font-size: 0.75rem; transition: transform 0.2s;"></i>`;
            html += `<span>Upload</span>`;
            html += `<span class="badge bg-secondary ms-2" style="font-size: 0.65rem;">${this.countFiles(data.directories.upload.files)}</span>`;
            html += `</button>`;
            html += `<div class="collapse" id="${uploadId}">`;
            html += '<ul class="dataset-files-list" style="list-style: none; padding-left: 0;">';
            if (data.directories.upload.files.length > 0) {
                html += this.renderFileTreeInline(data.directories.upload.files, 'upload', 0, 'upload');
            } else {
                html += '<li class="text-muted small">No files in upload directory</li>';
            }
            html += '</ul>';
            html += `</div>`;
            html += '</div>';
        }
        
        // Converted directory section
        // Show section if directory exists, even if empty
        if (data.directories.converted.exists) {
            hasFiles = true;
            const convertedId = 'converted-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);
            html += '<div class="file-directory-section mb-2">';
            html += `<button class="dataset-file-toggle" data-bs-toggle="collapse" data-bs-target="#${convertedId}" style="background: none; border: none; color: var(--fg-color); cursor: pointer; padding: 0.25rem 0.5rem; display: flex; align-items: center; width: 100%; font-weight: 500;">`;
            html += `<i class="fas fa-chevron-right me-2 file-chevron" style="font-size: 0.75rem; transition: transform 0.2s;"></i>`;
            html += `<span>Converted</span>`;
            html += `<span class="badge bg-secondary ms-2" style="font-size: 0.65rem;">${this.countFiles(data.directories.converted.files)}</span>`;
            html += `</button>`;
            html += `<div class="collapse" id="${convertedId}">`;
            html += '<ul class="dataset-files-list" style="list-style: none; padding-left: 0;">';
            if (data.directories.converted.files.length > 0) {
                html += this.renderFileTreeInline(data.directories.converted.files, 'converted', 0, 'converted');
            } else {
                html += '<li class="text-muted small">No files in converted directory</li>';
            }
            html += '</ul>';
            html += `</div>`;
            html += '</div>';
        }
        
        if (!hasFiles) {
            html += '<p class="text-muted small">No files found</p>';
        }
        
        html += '</div>';
        return html;
    }
    
    /**
     * Count total files in a file tree (recursive)
     */
    countFiles(items) {
        let count = 0;
        for (const item of items) {
            if (item.type === 'file') {
                count++;
            } else if (item.type === 'directory' && item.children) {
                count += this.countFiles(item.children);
            }
        }
        return count;
    }

    /**
     * Render file tree inline with collapsible folders
     */
    renderFileTreeInline(items, basePath = '', level = 0, directory = 'upload') {
        let html = '';
        const uniqueId = 'files-' + basePath.replace(/[^a-zA-Z0-9]/g, '-') + '-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);
        
        for (const item of items) {
            if (item.type === 'directory') {
                const dirId = uniqueId + '-dir-' + item.path.replace(/[^a-zA-Z0-9]/g, '-');
                const hasChildren = item.children && item.children.length > 0;
                const hasExcludedFiles = item.has_excluded_files || false;
                const excludedCount = item.excluded_file_count || 0;
                
                html += `<li class="dataset-file-item dataset-file-dir" style="padding-left: ${level * 1.5}rem;">`;
                html += `<button class="dataset-file-toggle" data-bs-toggle="collapse" data-bs-target="#${dirId}" style="background: none; border: none; color: var(--fg-color); cursor: pointer; padding: 0.25rem 0.5rem; display: flex; align-items: center; width: 100%;">`;
                html += `<i class="fas fa-chevron-right me-2 file-chevron" style="font-size: 0.75rem; transition: transform 0.2s;"></i>`;
                html += `<i class="fas fa-folder me-2"></i>`;
                html += `<span>${this.escapeHtml(item.name)}</span>`;
                if (hasChildren) {
                    html += `<span class="badge bg-secondary ms-2" style="font-size: 0.65rem;">${item.children.length}</span>`;
                }
                // Show indicator if directory has excluded files (like .bin files)
                if (hasExcludedFiles && excludedCount > 0) {
                    html += `<span class="text-muted small ms-2" title="${excludedCount} hidden file(s) (e.g., .bin files)">(${excludedCount} hidden)</span>`;
                }
                html += `</button>`;
                html += `<div class="collapse" id="${dirId}">`;
                if (hasChildren) {
                    html += '<ul class="dataset-files-list" style="list-style: none; padding-left: 0;">';
                    html += this.renderFileTreeInline(item.children, basePath, level + 1, directory);
                    html += '</ul>';
                } else if (hasExcludedFiles) {
                    // Show message if directory only has excluded files
                    html += '<ul class="dataset-files-list" style="list-style: none; padding-left: 0;">';
                    html += `<li class="text-muted small" style="padding-left: ${(level + 1) * 1.5}rem; font-style: italic; padding-top: 0.25rem;">Contains ${excludedCount} hidden file(s) (e.g., .bin files)</li>`;
                    html += '</ul>';
                }
                html += `</div>`;
                html += '</li>';
            } else {
                // Determine file type for click handling
                const fileName = item.name.toLowerCase();
                const textExtensions = ['.txt', '.json', '.idx', '.log', '.xml', '.csv', '.md', '.yaml', '.yml', '.ini', '.conf', '.cfg'];
                const imageExtensions = ['.tiff', '.tif', '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg'];
                
                const isTextFile = textExtensions.some(ext => fileName.endsWith(ext));
                const isImageFile = imageExtensions.some(ext => fileName.endsWith(ext));
                const isClickable = isTextFile || isImageFile;
                
                // Build file path (relative to directory)
                const filePath = item.path || item.name;
                
                html += `<li class="dataset-file-item dataset-file-file ${isClickable ? 'clickable-file' : ''}" 
                             style="padding-left: ${(level + 1) * 1.5}rem; ${isClickable ? 'cursor: pointer;' : ''}"
                             ${isClickable ? `data-file-path="${this.escapeHtml(filePath)}" data-file-name="${this.escapeHtml(item.name)}" data-file-type="${isTextFile ? 'text' : 'image'}" data-directory="${directory}"` : ''}>`;
                html += `<i class="fas ${isTextFile ? 'fa-file-alt' : isImageFile ? 'fa-image' : 'fa-file'} me-2"></i>`;
                html += `<span>${this.escapeHtml(item.name)}</span>`;
                if (item.size) {
                    html += `<span class="text-muted small ms-2">(${this.formatFileSize(item.size)})</span>`;
                }
                html += '</li>';
            }
        }
        
        return html;
    }

    /**
     * Display dataset files structure
     */
    displayDatasetFiles(data) {
        const filesContainer = document.getElementById('datasetFiles');
        if (!filesContainer) return;

        let html = '';

        // Upload directory
        if (data.directories.upload.exists && data.directories.upload.files.length > 0) {
            html += `<div class="file-directory mb-2">`;
            html += `<div class="file-dir-header" data-bs-toggle="collapse" data-bs-target="#uploadFiles">`;
            html += `<i class="fas fa-folder me-2"></i><strong>Upload</strong>`;
            html += `<span class="badge bg-secondary ms-2">${this.countFiles(data.directories.upload.files)}</span>`;
            html += `</div>`;
            html += `<div class="collapse" id="uploadFiles">`;
            html += this.renderFileTree(data.directories.upload.files, 'upload');
            html += `</div>`;
            html += `</div>`;
        }

        // Converted directory
        if (data.directories.converted.exists && data.directories.converted.files.length > 0) {
            html += `<div class="file-directory mb-2">`;
            html += `<div class="file-dir-header" data-bs-toggle="collapse" data-bs-target="#convertedFiles">`;
            html += `<i class="fas fa-folder me-2"></i><strong>Converted</strong>`;
            html += `<span class="badge bg-secondary ms-2">${this.countFiles(data.directories.converted.files)}</span>`;
            html += `</div>`;
            html += `<div class="collapse" id="convertedFiles">`;
            html += this.renderFileTree(data.directories.converted.files, 'converted');
            html += `</div>`;
            html += `</div>`;
        }

        if (!html) {
            html = `<p class="text-muted small">No files found</p>`;
        }

        filesContainer.innerHTML = html;
    }

    /**
     * Count total files (recursive)
     */
    countFiles(items) {
        let count = 0;
        for (const item of items) {
            if (item.type === 'file') {
                count++;
            } else if (item.type === 'directory' && item.children) {
                count += this.countFiles(item.children);
            }
        }
        return count;
    }

    /**
     * Render file tree recursively
     */
    renderFileTree(items, basePath = '', level = 0) {
        let html = '<ul class="file-tree" style="list-style: none; padding-left: ' + (level * 1.5) + 'rem;">';
        
        for (const item of items) {
            if (item.type === 'directory') {
                const uniqueId = 'dir-' + basePath + '-' + item.path.replace(/[^a-zA-Z0-9]/g, '-');
                html += `<li class="file-tree-item">`;
                html += `<div class="file-tree-dir" data-bs-toggle="collapse" data-bs-target="#${uniqueId}">`;
                html += `<i class="fas fa-folder me-1"></i>`;
                html += `<span>${this.escapeHtml(item.name)}</span>`;
                if (item.children && item.children.length > 0) {
                    html += `<span class="badge bg-secondary ms-2">${item.children.length}</span>`;
                }
                html += `</div>`;
                html += `<div class="collapse" id="${uniqueId}">`;
                if (item.children && item.children.length > 0) {
                    html += this.renderFileTree(item.children, basePath, level + 1);
                }
                html += `</div>`;
                html += `</li>`;
            } else {
                html += `<li class="file-tree-item">`;
                html += `<div class="file-tree-file">`;
                html += `<i class="fas fa-file me-1"></i>`;
                html += `<span>${this.escapeHtml(item.name)}</span>`;
                if (item.size) {
                    html += `<span class="text-muted small ms-2">(${this.formatFileSize(item.size)})</span>`;
                }
                html += `</div>`;
                html += `</li>`;
            }
        }
        
        html += '</ul>';
        return html;
    }

    /**
     * Format file size
     */
    formatFileSize(bytes) {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
    }

    /**
     * Load current user email and team memberships (cached).
     */
    async ensureUserContext() {
        if (this.currentUserEmail && this.userTeams) {
            return;
        }
        try {
            const userResponse = await fetch(`${getApiBasePath()}/user-info.php`);
            if (userResponse.ok) {
                const userData = await userResponse.json();
                if (userData.success) {
                    this.currentUserEmail = userData.user?.email || userData.email || userData.user?.id || userData.id;
                }
            }
        } catch (error) {
            console.warn('Could not get user info:', error);
        }
        const uuids = new Set();
        const names = new Set();
        try {
            const teamsResponse = await fetch(`${getApiBasePath()}/get-teams.php`);
            if (teamsResponse.ok) {
                const teamsData = await teamsResponse.json();
                if (teamsData.success && Array.isArray(teamsData.teams)) {
                    for (const team of teamsData.teams) {
                        if (team.uuid) uuids.add(String(team.uuid));
                        if (team.team_name) names.add(String(team.team_name));
                    }
                }
            }
        } catch (error) {
            console.warn('Could not load teams for permission check:', error);
        }
        this.userTeams = { uuids: [...uuids], names: [...names] };
    }

    /**
     * Owner email for permission / contact (team-shared and direct-share datasets).
     */
    getDatasetOwnerEmail(dataset) {
        if (!dataset) return '';
        return String(
            dataset.owner_email ||
            dataset.user ||
            dataset.user_email ||
            dataset.owner ||
            dataset.user_id ||
            ''
        ).trim();
    }

    /**
     * True if the current user owns this dataset.
     */
    isDatasetOwner(dataset) {
        if (!dataset) return false;
        if (dataset.is_owner === true) return true;
        if (dataset.is_owner === false) return false;
        const email = this.currentUserEmail;
        if (!email) return false;
        return dataset.user === email ||
            dataset.user_email === email ||
            dataset.user_id === email;
    }

    /**
     * True if user belongs to dataset team (UUID, name, or legacy team_uuid-as-name).
     */
    userInDatasetTeam(dataset) {
        if (!dataset || !this.userTeams) return false;
        const refs = new Set([
            dataset.team_uuid,
            dataset.team_name,
            dataset.team_id,
        ].filter(Boolean).map(String));
        if (refs.size === 0) return false;
        for (const id of this.userTeams.uuids) {
            if (refs.has(id)) return true;
        }
        for (const name of this.userTeams.names) {
            if (refs.has(name)) return true;
        }
        return false;
    }

    /**
     * Check if current user can download a dataset based on is_downloadable setting
     * @param {Object} dataset - Dataset object with is_downloadable, user, user_email, team_uuid fields
     * @returns {boolean} - True if user can download, false otherwise
     */
    async canDownloadDataset(dataset) {
        if (!dataset) return false;

        if (dataset.can_download === true) return true;
        if (dataset.can_download === false) return false;

        await this.ensureUserContext();

        const isDownloadable = dataset.is_downloadable || 'only owner';
        if (isDownloadable === 'public') {
            return true;
        }

        if (!this.currentUserEmail) {
            return false;
        }

        if (this.isDatasetOwner(dataset)) {
            return true;
        }

        if (isDownloadable === 'only owner') {
            return false;
        }

        if (isDownloadable === 'only team') {
            return this.userInDatasetTeam(dataset);
        }

        return false;
    }

    /**
     * Select dataset - public method that can be called directly
     * This is an alias for handleDatasetSelection that accepts parameters directly
     */
    async selectDataset(datasetId, datasetName, datasetUuid, datasetServer) {
        // Create a fake dataset link object to pass to handleDatasetSelection
        const fakeLink = {
            dataset: {
                datasetId: datasetId,
                datasetName: datasetName,
                datasetUuid: datasetUuid,
                datasetServer: datasetServer
            }
        };
        return this.handleDatasetSelection(fakeLink);
    }

    /**
     * Handle dataset selection
     */
    async handleDatasetSelection(datasetLink) {
        const datasetId = datasetLink.dataset.datasetId;
        const datasetName = datasetLink.dataset.datasetName;
        const datasetUuid = datasetLink.dataset.datasetUuid;
        const datasetServer = datasetLink.dataset.datasetServer;
        
        // Check if we just loaded this dataset (prevent rapid re-clicks within 1 second)
        const currentId = this.currentDataset?.id;
        if (currentId === datasetId && this.lastLoadTime && (Date.now() - this.lastLoadTime) < 1000) {
            console.log('⏭️ Same dataset was just loaded, ignoring rapid re-click');
            return;
        }
        
        // Prevent multiple simultaneous selections
        if (this.isSelectingDataset) {
            // Check if it's the same dataset
            if (currentId === datasetId) {
                console.log('⏭️ Same dataset already being selected, ignoring duplicate click');
                return;
            }
            // Different dataset - queue it
            console.log('⏭️ Dataset selection already in progress, queuing this selection');
            this.pendingSelection = datasetLink;
            return;
        }
        
        // Mark as selecting (do this early to prevent duplicate calls)
        this.isSelectingDataset = true;
        
        try {
            // Update active state (only if datasetLink is a real DOM element)
            if (datasetLink && datasetLink.classList) {
                document.querySelectorAll('.dataset-link').forEach(link => {
                    link.classList.remove('active');
                });
                datasetLink.classList.add('active');
            }

        // Store current dataset
        this.currentDataset = {
            id: datasetId,
            name: datasetName,
            uuid: datasetUuid,
            server: datasetServer
        };

        if (window.usageTracker) {
            window.usageTracker.beginDataset({
                dataset_id: datasetId,
                dataset_uuid: datasetUuid,
                dataset_name: datasetName,
            });
        }

        // Fetch dataset details once and reuse for both details display and dashboard selection
        let datasetDetails = null;
        try {
            const response = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetId}`);
            const data = await response.json();
            if (data.success && data.dataset) {
                datasetDetails = data.dataset;
                // Store full dataset details in currentDataset
                this.currentDataset.details = datasetDetails;
                
                const resolvedConnection = this.resolveDatasetConnection(datasetDetails);
                this.currentDataset.uuid = resolvedConnection.effectiveUuid || this.currentDataset.uuid;
                this.currentDataset.server = resolvedConnection.datasetServer;
                if (resolvedConnection.datasetServer === 'true') {
                    console.log('Using remote dataset with canonical UUID:', this.currentDataset.uuid);
                }
                
                console.log('Dataset details fetched:', {
                    preferred_dashboard: datasetDetails.preferred_dashboard,
                    has_preferred: !!datasetDetails.preferred_dashboard,
                    preferred_type: typeof datasetDetails.preferred_dashboard
                });

                if (window.viewerManager && typeof window.viewerManager.populateViewerSelector === 'function') {
                    window.viewerManager.populateViewerSelector();
                }

                // Update viewer-toolbar dropdown to match preferred_dashboard if it exists (after repopulate for ORNL-only list)
                if (datasetDetails.preferred_dashboard && datasetDetails.preferred_dashboard.trim() !== '') {
                    const viewerTypeSelect = document.getElementById('viewerType');
                    if (viewerTypeSelect) {
                        // Try to find matching option (case-insensitive)
                        const preferredDashboard = datasetDetails.preferred_dashboard.trim();
                        console.log('Looking for preferred_dashboard in dropdown:', preferredDashboard);
                        console.log('Available options:', Array.from(viewerTypeSelect.options).map(opt => ({ value: opt.value, text: opt.text })));
                        
                        const option = Array.from(viewerTypeSelect.options).find(opt => 
                            opt.value === preferredDashboard || 
                            opt.value.toLowerCase() === preferredDashboard.toLowerCase() ||
                            opt.text.toLowerCase() === preferredDashboard.toLowerCase() ||
                            opt.text.toLowerCase().includes(preferredDashboard.toLowerCase())
                        );
                        if (option) {
                            viewerTypeSelect.value = option.value;
                            console.log('✅ Updated viewer-toolbar to match preferred_dashboard:', preferredDashboard, '->', option.value);
                        } else {
                            console.warn('⚠️ Could not find viewer-toolbar option for preferred_dashboard:', preferredDashboard);
                        }
                    }
                } else {
                    console.log('No preferred_dashboard set for this dataset');
                }
            }
        } catch (error) {
            console.warn('Could not fetch dataset details:', error);
        }

        // Load dataset details for display
        if (datasetDetails) {
            this.displayDatasetDetails(datasetDetails);
        } else {
            this.loadDatasetDetails(datasetId);
        }

        // Use smart dashboard selection FIRST, before loading
        // This ensures we get the best dashboard based on dimension, not the toolbar value
        // Use canonical dataset UUID for all dataset API calls and dashboard params.
        const effectiveUuid = this.currentDataset?.uuid || datasetUuid;
        const effectiveServer = this.currentDataset?.server || datasetServer;
        
        let selectedDashboard = null;
        if (window.viewerManager && this.selectDashboardForDataset) {
            try {
                selectedDashboard = await this.selectDashboardForDataset(
                    datasetId,
                    effectiveUuid,
                    datasetDetails?.preferred_dashboard || this.currentDataset?.preferred_dashboard || null
                );
                
                // Update toolbar selector to match the auto-selected dashboard
                if (window.viewerManager && typeof window.viewerManager.updateViewerSelector === 'function') {
                    window.viewerManager.updateViewerSelector(selectedDashboard);
                }
                
                console.log('✅ Smart selection complete. Selected dashboard:', selectedDashboard);
            } catch (error) {
                console.error('Error in smart dashboard selection:', error);
                // Fall back to loadDashboard's own selection logic
            }
        }

        // Load dashboard with the smart-selected dashboard (or let it use its own logic if selection failed)
        // Use effectiveUuid and effectiveServer which may have been updated
        await this.loadDashboard(datasetId, datasetName, effectiveUuid, effectiveServer, selectedDashboard, datasetDetails);

        // Record load time to prevent rapid re-clicks
        this.lastLoadTime = Date.now();

        console.log('Dataset selected:', this.currentDataset);
        
        } finally {
            // Clear selection flag
            this.isSelectingDataset = false;
            
            // Process any pending selection ONLY if it's different from what we just loaded
            if (this.pendingSelection) {
                const pending = this.pendingSelection;
                const pendingId = pending.dataset?.datasetId;
                this.pendingSelection = null;
                
                // Only process if it's a different dataset
                if (pendingId && pendingId !== this.currentDataset?.id) {
                    console.log('🔄 Processing pending dataset selection for different dataset:', pendingId);
                    // Use setTimeout to avoid recursion issues
                    setTimeout(() => {
                        this.handleDatasetSelection(pending);
                    }, 100);
                } else {
                    console.log('⏭️ Skipping pending selection - same dataset or invalid');
                }
            }
        }
    }

    /**
     * Load dataset details
     */
    async loadDatasetDetails(datasetId) {
        const detailsContainer = document.getElementById('datasetDetails');
        if (!detailsContainer) return;

        // Show loading state
        detailsContainer.innerHTML = `
            <div class="text-center">
                <div class="spinner-border text-primary" role="status">
                    <span class="visually-hidden">Loading...</span>
                </div>
                <p class="mt-2">Loading details...</p>
            </div>
        `;

        try {
            const response = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetId}`);
            const data = await response.json();

            if (data.success) {
                this.displayDatasetDetails(data.dataset);
            } else {
                this.displayErrorDetails(data.error);
            }
        } catch (error) {
            console.error('Error loading dataset details:', error);
            this.displayErrorDetails('Failed to load dataset details');
        }
    }

    /**
     * Display dataset details
     */
    async displayDatasetDetails(dataset) {
        const detailsContainer = document.getElementById('datasetDetails');
        if (!detailsContainer) return;

        // Show loading state
        detailsContainer.innerHTML = `
            <div class="text-center">
                <div class="spinner-border spinner-border-sm text-primary" role="status">
                    <span class="visually-hidden">Loading...</span>
                </div>
                <p class="small text-muted mt-2">Loading folder options...</p>
            </div>
        `;

        // Load folders
        let folders = [];
        try {
            const foldersResponse = await fetch(`${getApiBasePath()}/get-folders.php`);
            const foldersData = await foldersResponse.json();
            if (foldersData.success) {
                folders = foldersData.folders || [];
            }
        } catch (error) {
            console.warn('Could not load folders:', error);
        }

        // Format tags for display/editing
        const tagsValue = Array.isArray(dataset.tags) ? dataset.tags.join(', ') : (dataset.tags || '');
        
        // Load dashboard options from API
        let dashboardOptions = [];
        let dashboardMap = {}; // Map dashboard ID to display name
        try {
            const dashResponse = await fetch(`${getApiBasePath()}/dashboards.php`);
            if (dashResponse.ok) {
                const dashData = await dashResponse.json();
                if (dashData.success && dashData.dashboards) {
                    // Filter enabled dashboards and remove duplicates
                    const seen = new Set();
                    dashboardOptions = dashData.dashboards
                        .filter(d => d.enabled && !seen.has(d.id))
                        .map(d => {
                            seen.add(d.id);
                            // Store mapping of ID to display name
                            // Also create reverse mapping: display_name -> id for preference matching
                            const displayName = d.display_name || d.name || d.id;
                            dashboardMap[d.id] = displayName;
                            // Also map display name variations to ID for preference matching
                            dashboardMap[displayName] = d.id;
                            dashboardMap[displayName.toLowerCase()] = d.id;
                            if (d.name && d.name !== displayName) {
                                dashboardMap[d.name] = d.id;
                                dashboardMap[d.name.toLowerCase()] = d.id;
                            }
                            return d.id;
                        });
                }
            }
        } catch (error) {
            console.warn('Could not load dashboards from API, using fallback:', error);
        }
        
        // Fallback if API fails
        if (dashboardOptions.length === 0) {
            dashboardOptions = [
                'OpenVisusSlice',
                '3DPlotly',
                '4D_Dashboard',
                '3DVTK',
                'magicscan'
            ];
            // Create fallback map
            dashboardOptions.forEach(id => {
                dashboardMap[id] = id; // Use ID as fallback display name
            });
        }
        
        // Get preferred dashboard display name
        const preferredDashboardId = dataset.preferred_dashboard || '';
        let preferredDashboardDisplayName = 'Default';
        
        if (preferredDashboardId) {
            // Try to get display name from dashboardMap first
            if (dashboardMap[preferredDashboardId]) {
                preferredDashboardDisplayName = dashboardMap[preferredDashboardId];
            } else if (window.viewerManager && window.viewerManager.viewers) {
                // Fallback to viewerManager if available
                const viewer = window.viewerManager.viewers[preferredDashboardId];
                if (viewer && viewer.name) {
                    preferredDashboardDisplayName = viewer.name;
                } else {
                    // Try case-insensitive match
                    const normalizedId = preferredDashboardId.toLowerCase();
                    const matchingViewer = Object.values(window.viewerManager.viewers).find(v => {
                        const vId = (v.id || '').toLowerCase();
                        const vType = (v.type || '').toLowerCase();
                        return vId === normalizedId || vType === normalizedId;
                    });
                    if (matchingViewer && matchingViewer.name) {
                        preferredDashboardDisplayName = matchingViewer.name;
                    } else {
                        preferredDashboardDisplayName = preferredDashboardId;
                    }
                }
            } else {
                preferredDashboardDisplayName = preferredDashboardId;
            }
        }
        
        // Build folder options HTML
        const folderOptions = `
            <option value="">-- No Folder --</option>
            ${folders.map(f => `<option value="${this.escapeHtml(f.uuid)}" ${(dataset.folder_uuid || '') === f.uuid ? 'selected' : ''}>${this.escapeHtml(f.name)}</option>`).join('')}
            <option value="__CREATE__">+ Create New Folder</option>
        `;
        
        // Get folder name for display
        const folderName = folders.find(f => f.uuid === dataset.folder_uuid)?.name || (dataset.folder_uuid || 'None');
        const rawDatasetMessage = dataset.status_message || dataset.error_message || dataset.conversion_last_error || '';
        const datasetStatus = String(dataset.status || '').toLowerCase().trim();
        const canonicalState = String(dataset.canonical_state || '').toLowerCase().trim();
        const readyStatuses = new Set(['done', 'ready', 'completed', 'uploaded']);
        const isStaleUploadWaitMessage = rawDatasetMessage.toLowerCase().includes('waiting for the rest of the selected local files');
        const datasetMessage = (!dataset.upload_interrupted && isStaleUploadWaitMessage && (readyStatuses.has(datasetStatus) || canonicalState === 'ready'))
            ? ''
            : rawDatasetMessage;
        const isInterruptedUpload = dataset.upload_interrupted || (
            (dataset.status || '').toLowerCase() === 'failed' &&
            datasetMessage.toLowerCase().includes('upload interrupted')
        );

        await this.ensureUserContext();
        const isOwner = this.isDatasetOwner(dataset);
        const ownerEmail = this.getDatasetOwnerEmail(dataset);
        const isTeamOrSharedAccess = !isOwner && (
            Boolean(dataset.team_uuid || dataset.team_name) ||
            this.userInDatasetTeam(dataset) ||
            dataset.is_owner === false
        );
        const ownerDetailHtml = ownerEmail ? `
                        <div class="detail-item mb-2">
                            <span class="detail-label">Owner:</span>
                            <span class="detail-value">${this.escapeHtml(ownerEmail)}</span>
                            ${isTeamOrSharedAccess ? `
                            <div class="small text-muted mt-1">
                                Contact the owner to request permissions or changes.
                            </div>
                            ` : ''}
                        </div>
        ` : '';
        const teamDisplay = dataset.team_name || dataset.team_uuid || 'None';
        const shareButton = `
                        <button type="button" class="btn btn-sm btn-outline-primary" data-action="share" data-dataset-id="${dataset.id || dataset.uuid}" title="Share">
                            <i class="fas fa-share"></i> <span class="btn-label">Share</span>
                        </button>
        `;
        const ownerActionButtons = isOwner ? `
                        ${shareButton}
                        <button type="button" class="btn btn-sm btn-outline-primary" data-action="move-to-s3" data-dataset-id="${dataset.id || dataset.uuid}" title="Move this dataset to S3">
                            <i class="fas fa-cloud-upload-alt"></i> <span class="btn-label">Move to S3</span>
                        </button>
                        <button type="button" class="btn btn-sm btn-outline-primary" data-action="delete" data-dataset-id="${dataset.id || dataset.uuid}" title="Delete">
                            <i class="fas fa-trash"></i> <span class="btn-label">Delete</span>
                        </button>
                        <button type="button" class="btn btn-sm btn-outline-primary" id="editDatasetBtn" data-dataset-id="${dataset.id || dataset.uuid}" title="Edit">
                            <i class="fas fa-edit"></i> <span class="btn-label">Edit</span>
                        </button>
                        <button type="button" class="btn btn-sm btn-outline-primary" data-action="add-files"
                                data-dataset-id="${dataset.id || dataset.uuid}"
                                title="Upload additional files to this dataset">
                            <i class="fas fa-plus"></i> <span class="btn-label">Add Files</span>
                        </button>
                        <button type="button" class="btn btn-sm btn-outline-primary retry-conversion-details-btn" 
                                data-dataset-uuid="${dataset.uuid || dataset.id}"
                                data-dataset-name="${this.escapeHtml(dataset.name || 'Dataset')}"
                                title="Retry">
                            <i class="fas fa-redo"></i> <span class="btn-label">Retry</span>
                        </button>
        ` : shareButton;

        const statusNoticeHtml = datasetMessage ? `
            <div class="alert alert-${isInterruptedUpload ? 'warning' : 'danger'} py-2 small mb-3">
                <div class="fw-semibold mb-1">
                    <i class="fas fa-${isInterruptedUpload ? 'exclamation-triangle' : 'exclamation-circle'}"></i>
                    ${isInterruptedUpload ? 'Upload interrupted' : 'Processing message'}
                </div>
                <div>${this.escapeHtml(datasetMessage)}</div>
                ${isInterruptedUpload ? `
                    <div class="mt-2">
                        Delete this incomplete dataset, then reselect the same local folder/files and upload again.
                    </div>
                ` : ''}
            </div>
        ` : '';
        
        const html = `
            <div class="dataset-details">
                <h6><i class="fas fa-info-circle"></i> Dataset Details</h6>
                
                <!-- Dataset Name -->
                <div class="mb-2">
                    <h6 class="text-primary mb-2">${this.escapeHtml(dataset.name || 'Unnamed Dataset')}</h6>
                </div>
                
                <!-- Action Buttons (owner: Share/Delete/Edit/Retry; all: dashboard links) -->
                <div class="dataset-actions mb-3 pb-2 border-bottom">
                    ${ownerActionButtons ? `<div class="dataset-action-grid">${ownerActionButtons}</div>` : ''}
                    <div class="dataset-link-row">
                        <button type="button" class="btn btn-sm btn-outline-primary dataset-action-wide" data-action="copy-dashboard-link" 
                                data-dataset-id="${dataset.id || dataset.uuid}"
                                data-dataset-uuid="${dataset.uuid || dataset.id}"
                                data-dataset-name="${this.escapeHtml(dataset.name || '')}"
                                data-dataset-server="${this.escapeHtml(dataset.server || '')}"
                                title="Copy direct link to open this dataset's dashboard in a new window">
                            <i class="fas fa-link"></i> <span class="btn-label">Copy Dashboard Link</span>
                        </button>
                        <button type="button" class="btn btn-sm btn-outline-primary" data-action="open-dashboard-link" 
                                data-dataset-id="${dataset.id || dataset.uuid}"
                                data-dataset-uuid="${dataset.uuid || dataset.id}"
                                data-dataset-name="${this.escapeHtml(dataset.name || '')}"
                                data-dataset-server="${this.escapeHtml(dataset.server || '')}"
                                title="Open this dataset's dashboard in a new tab">
                            <i class="fas fa-external-link-alt"></i>
                        </button>
                    </div>
                </div>
                
                <form id="datasetDetailsForm" class="dataset-details-form">
                    <input type="hidden" name="dataset_id" value="${dataset.id || dataset.uuid}">
                    
                    <!-- View Mode (Read-only) -->
                    <div id="datasetViewMode" class="dataset-view-mode">
                        ${statusNoticeHtml}
                        <div class="detail-item mb-2">
                            <span class="detail-label">Name:</span>
                            <span class="detail-value">${this.escapeHtml(dataset.name || '')}</span>
                        </div>
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">Tags:</span>
                            <span class="detail-value">${this.escapeHtml(tagsValue || 'None')}</span>
                        </div>
                        
                        ${ownerDetailHtml}
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">Folder:</span>
                            <span class="detail-value">${this.escapeHtml(folderName)}</span>
                        </div>
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">Team/Group:</span>
                            <span class="detail-value">${this.escapeHtml(teamDisplay)}</span>
                        </div>
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">Dimensions:</span>
                            <span class="detail-value">${this.escapeHtml(dataset.dimensions || 'N/A')}</span>
                        </div>
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">Preferred Dashboard:</span>
                            <span class="detail-value">${this.escapeHtml(preferredDashboardDisplayName)}</span>
                        </div>
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">Size:</span>
                            <span class="detail-value">${this.formatFileSize(dataset.data_size || 0)}</span>
                        </div>
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">Created:</span>
                            <span class="detail-value">${this.formatDate(dataset.created_at || dataset.time)}</span>
                        </div>
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">Sensor:</span>
                            <span class="detail-value">${this.escapeHtml(dataset.sensor || 'Unknown')}</span>
                        </div>
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">Status:</span>
                            <span class="badge bg-${this.getStatusColor(dataset.status)}">${this.escapeHtml(dataset.status || 'unknown')}</span>
                        </div>
                        
                        ${dataset.compression_status ? `
                        <div class="detail-item mb-2">
                            <span class="detail-label">Compression Status:</span>
                            <span class="badge bg-${this.getStatusColor(dataset.compression_status)}">${this.escapeHtml(dataset.compression_status || 'unknown')}</span>
                        </div>
                        ` : ''}
                        
                        ${dataset.google_drive_link ? `
                        <div class="detail-item mb-2">
                            <span class="detail-label">Data Link:</span>
                            <span class="detail-value small text-muted" style="word-break: break-all;">${this.escapeHtml(redactUrlSecretsForDisplay(dataset.google_drive_link))}</span>
                        </div>
                        ` : ''}
                        
                        ${dataset.is_public !== undefined ? `
                        <div class="detail-item mb-2">
                            <span class="detail-label">Public:</span>
                            <span class="detail-value">
                                <span class="badge bg-${dataset.is_public ? 'success' : 'secondary'}">
                                    ${dataset.is_public ? 'Yes' : 'No'}
                                </span>
                            </span>
                        </div>
                        ` : ''}
                        
                        <div class="detail-item mb-2">
                            <span class="detail-label">UUID:</span>
                            <span class="detail-value small text-muted" style="word-break: break-all;">${this.escapeHtml(dataset.uuid || '')}</span>
                        </div>
                    </div>
                    
                    <!-- Edit Mode (Editable Fields) -->
                    <div id="datasetEditMode" class="dataset-edit-mode" style="display: none;">
                        <div class="mb-2">
                            <label class="form-label small">Name:</label>
                            <input type="text" class="form-control form-control-sm" name="name" 
                                   value="${this.escapeHtml(dataset.name || '')}" 
                                   placeholder="Dataset name">
                        </div>
                        
                        <div class="mb-2">
                            <label class="form-label small">Tags:</label>
                            <input type="text" class="form-control form-control-sm" name="tags" 
                                   value="${this.escapeHtml(tagsValue)}" 
                                   placeholder="Comma-separated tags">
                        </div>
                        
                        <div class="mb-2">
                            <label class="form-label small">Folder:</label>
                            <select class="form-select form-select-sm" name="folder_uuid" id="datasetFolderSelect">
                                ${folderOptions}
                            </select>
                            <div id="datasetNewFolderInput" class="mt-2" style="display: none;">
                                <input type="text" class="form-control form-control-sm" name="new_folder_name" 
                                       placeholder="Enter new folder name" id="datasetNewFolderName">
                            </div>
                        </div>
                        
                        <div class="mb-2">
                            <label class="form-label small">Team/Group:</label>
                            <input type="text" class="form-control form-control-sm" name="team_uuid" 
                                   value="${this.escapeHtml(dataset.team_uuid || '')}" 
                                   placeholder="Team/Group UUID">
                        </div>
                        
                        <div class="mb-2">
                            <label class="form-label small">Dimensions:</label>
                            <input type="text" class="form-control form-control-sm" name="dimensions" 
                                   value="${this.escapeHtml(dataset.dimensions || '')}" 
                                   placeholder="e.g., 1024x1024x100">
                        </div>
                        
                        <div class="mb-2">
                            <label class="form-label small">Dashboard Preferred:</label>
                            <select class="form-select form-select-sm" name="preferred_dashboard">
                                ${dashboardOptions.map(opt => {
                                    // Use dashboard ID as value, but display name as text
                                    const displayName = dashboardMap[opt] || opt;
                                    // Check if this option matches the saved preferred_dashboard
                                    // Try both ID and display name matching
                                    const isSelected = (dataset.preferred_dashboard || '').toLowerCase() === opt.toLowerCase() ||
                                                      (dataset.preferred_dashboard || '').toLowerCase() === displayName.toLowerCase();
                                    return `<option value="${opt}" ${isSelected ? 'selected' : ''}>${displayName}</option>`;
                                }).join('')}
                            </select>
                        </div>
                        
                        <div class="mb-2">
                            <label class="form-label small">Data Link (Google Drive/Remote):</label>
                            <input type="text" class="form-control form-control-sm" name="google_drive_link" 
                                   value="${(dataset.google_drive_link || '').trim() ? '' : this.escapeHtml(dataset.google_drive_link || '')}" 
                                   placeholder="${(dataset.google_drive_link || '').trim()
                                       ? this.escapeHtml(redactUrlSecretsForDisplay(dataset.google_drive_link))
                                       : 'https:// or s3:// ...'}"
                                   title="${(dataset.google_drive_link || '').trim()
                                       ? 'A link is already stored. Leave blank to keep it, or paste a new URL to replace it (credentials are not shown).'
                                       : ''}">
                            <small class="form-text text-muted">${(dataset.google_drive_link || '').trim()
                                ? 'Credentials in stored URLs are hidden. Leave blank to keep the current link, or paste a new URL to replace it.'
                                : 'Link to remote data (e.g., S3, external server). If provided and not a Google Drive link, data will be loaded remotely.'}</small>
                        </div>
                        
                        <div class="mb-2">
                            <div class="form-check">
                                <input class="form-check-input" type="checkbox" name="is_public" id="datasetIsPublic" 
                                       ${dataset.is_public ? 'checked' : ''}>
                                <label class="form-check-label" for="datasetIsPublic">
                                    Public
                                </label>
                                <small class="form-text text-muted d-block">Make this dataset publicly accessible</small>
                            </div>
                        </div>
                        
                        <div class="mb-2">
                            <label class="form-label">Download Permission:</label>
                            <select class="form-select form-select-sm" name="is_downloadable" id="datasetIsDownloadable">
                                <option value="only owner" ${(dataset.is_downloadable || 'only owner') === 'only owner' ? 'selected' : ''}>Only Owner</option>
                                <option value="only team" ${dataset.is_downloadable === 'only team' ? 'selected' : ''}>Only Team</option>
                                <option value="public" ${dataset.is_downloadable === 'public' ? 'selected' : ''}>Public</option>
                            </select>
                            <small class="form-text text-muted d-block">Who can download/export copies (team members can still view in the portal)</small>
                        </div>
                        
                        <div class="mb-2">
                            <div class="form-check">
                                <input class="form-check-input" type="checkbox" name="convert_to_idx" id="datasetConvertToIdx">
                                <label class="form-check-label" for="datasetConvertToIdx">
                                    Convert to IDX
                                </label>
                                <small class="form-text text-muted d-block">Queue this dataset for conversion to IDX format</small>
                            </div>
                        </div>
                        
                        <div class="d-flex gap-2 mt-3">
                            <button type="submit" class="btn btn-sm btn-primary">
                                <i class="fas fa-save"></i> Save Changes
                            </button>
                            <button type="button" class="btn btn-sm btn-outline-secondary" id="cancelEditBtn">
                                <i class="fas fa-times"></i> Cancel
                            </button>
                        </div>
                    </div>
                </form>
            </div>
        `;

        detailsContainer.innerHTML = html;
        
        // Store dataset data for edit mode toggle
        this.currentDatasetDetails = dataset;
        
        // Attach edit mode toggle
        const editBtn = detailsContainer.querySelector('#editDatasetBtn');
        const cancelBtn = detailsContainer.querySelector('#cancelEditBtn');
        const viewMode = detailsContainer.querySelector('#datasetViewMode');
        const editMode = detailsContainer.querySelector('#datasetEditMode');
        
        if (editBtn) {
            editBtn.addEventListener('click', () => {
                if (viewMode) viewMode.style.display = 'none';
                if (editMode) editMode.style.display = 'block';
                editBtn.style.display = 'none'; // Hide edit button when in edit mode
            });
        }
        
        if (cancelBtn) {
            cancelBtn.addEventListener('click', () => {
                if (viewMode) viewMode.style.display = 'block';
                if (editMode) editMode.style.display = 'none';
                if (editBtn) editBtn.style.display = 'block'; // Show edit button when back to view mode
            });
        }
        
        // Attach folder dropdown event listener
        const folderSelect = detailsContainer.querySelector('#datasetFolderSelect');
        const newFolderInput = detailsContainer.querySelector('#datasetNewFolderInput');
        if (folderSelect && newFolderInput) {
            folderSelect.addEventListener('change', (e) => {
                if (e.target.value === '__CREATE__') {
                    newFolderInput.style.display = 'block';
                } else {
                    newFolderInput.style.display = 'none';
                }
            });
        }
        
        // Attach form submit handler
        const form = detailsContainer.querySelector('#datasetDetailsForm');
        if (form) {
            form.addEventListener('submit', (e) => {
                e.preventDefault();
                this.saveDatasetChanges(form, dataset.id || dataset.uuid);
            });
        }
        
        // Attach retry button handler
        const retryBtn = detailsContainer.querySelector('.retry-conversion-details-btn');
        if (retryBtn) {
            retryBtn.addEventListener('click', (e) => {
                e.preventDefault();
                const datasetUuid = retryBtn.getAttribute('data-dataset-uuid');
                const datasetName = retryBtn.getAttribute('data-dataset-name');
                this.retryConversion(datasetUuid, datasetName, retryBtn);
            });
        }
    }
    
    /**
     * Collect relative paths of files in the dataset upload directory.
     */
    collectUploadFilePaths(items) {
        const paths = new Set();
        const walk = (nodes) => {
            for (const item of nodes || []) {
                if (item.type === 'file') {
                    const path = (item.path || item.name || '').replace(/\\/g, '/');
                    if (path) {
                        paths.add(path);
                    }
                } else if (item.type === 'directory' && item.children) {
                    walk(item.children);
                }
            }
        };
        walk(items);
        return paths;
    }

    targetPathForAddFile(file) {
        const rel = (file.webkitRelativePath || '').trim().replace(/\\/g, '/');
        return rel || file.name;
    }

    async fetchDatasetUploadFilePaths(datasetUuid) {
        try {
            const response = await fetch(
                `${getApiBasePath()}/dataset-files.php?dataset_uuid=${encodeURIComponent(datasetUuid)}`
            );
            const data = await response.json();
            if (!data.success) {
                return new Set();
            }
            return this.collectUploadFilePaths(data.directories?.upload?.files || []);
        } catch (error) {
            console.warn('Could not load existing dataset files for conflict check:', error);
            return new Set();
        }
    }

    async confirmDatasetFileReplacements(files, existingPaths) {
        const conflicts = [];
        const noConflict = [];

        for (const file of files) {
            const target = this.targetPathForAddFile(file);
            if (existingPaths.has(target)) {
                conflicts.push({ file, target });
            } else {
                noConflict.push(file);
            }
        }

        if (conflicts.length === 0) {
            return { filesToUpload: files, cancelled: false };
        }

        const preview = conflicts.map((entry) => entry.target).slice(0, 12);
        const remaining = conflicts.length - preview.length;
        const message = conflicts.length === 1
            ? `"${conflicts[0].target}" already exists in this dataset.\n\nReplace it?`
            : `These ${conflicts.length} file(s) already exist in this dataset:\n\n${
                preview.map((path) => `• ${path}`).join('\n')
            }${remaining > 0 ? `\n• …and ${remaining} more` : ''}\n\nReplace them?`;

        if (!window.confirm(message)) {
            if (noConflict.length === 0) {
                return { filesToUpload: [], cancelled: true };
            }
            const uploadRest = window.confirm(
                `Skip ${conflicts.length} existing file(s) and upload the other ${noConflict.length}?`
            );
            if (!uploadRest) {
                return { filesToUpload: [], cancelled: true };
            }
            return { filesToUpload: noConflict, cancelled: false };
        }

        return { filesToUpload: files, cancelled: false };
    }

    async startAddFilesToDataset(dataset) {
        await this.ensureUserContext();

        let resolvedDataset = dataset || {};
        const datasetUuid = resolvedDataset.uuid || resolvedDataset.id;
        if (!datasetUuid) {
            alert('Dataset UUID is missing.');
            return;
        }

        if (!resolvedDataset.name || !resolvedDataset.sensor) {
            try {
                const response = await fetch(
                    `${getApiBasePath()}/dataset-details.php?dataset_id=${encodeURIComponent(datasetUuid)}`
                );
                if (response.ok) {
                    const data = await response.json();
                    if (data.success && data.dataset) {
                        resolvedDataset = { ...data.dataset, ...resolvedDataset };
                    }
                }
            } catch (error) {
                console.warn('Could not load dataset details for add-files upload:', error);
            }
        }

        if (!this.isDatasetOwner(resolvedDataset)) {
            alert('Only the dataset owner can add files.');
            return;
        }

        let picker = document.getElementById('datasetAddFilesInput');
        if (!picker) {
            picker = document.createElement('input');
            picker.type = 'file';
            picker.id = 'datasetAddFilesInput';
            picker.multiple = true;
            picker.style.display = 'none';
            document.body.appendChild(picker);
        }

        picker.value = '';
        picker.onchange = async () => {
            const selected = Array.from(picker.files || []);
            if (selected.length === 0) {
                return;
            }

            const existingPaths = await this.fetchDatasetUploadFilePaths(datasetUuid);
            const { filesToUpload, cancelled } = await this.confirmDatasetFileReplacements(selected, existingPaths);
            if (cancelled || filesToUpload.length === 0) {
                return;
            }

            if (!window.uploadManager) {
                alert('Upload system is not available. Please refresh the page.');
                return;
            }

            await window.uploadManager.uploadFilesToExistingDataset(resolvedDataset, filesToUpload);
        };

        picker.click();
    }

    /**
     * Save dataset changes
     */
    async saveDatasetChanges(form, datasetId) {
        const formData = new FormData(form);
        
        // Handle folder creation if needed
        // When __CREATE__ is selected, use the folder name as the folder_uuid
        // (folders are identified by their name/UUID in the system)
        let folderUuid = formData.get('folder_uuid');
        if (folderUuid === '__CREATE__') {
            const newFolderName = formData.get('new_folder_name');
            if (!newFolderName || !newFolderName.trim()) {
                alert('Please enter a folder name');
                return;
            }
            // Use the folder name as the UUID (folders are identified by name)
            folderUuid = newFolderName.trim();
        }
        
        // Get checkbox values
        const isPublic = formData.get('is_public') === 'on';
        const convertToIdx = formData.get('convert_to_idx') === 'on';
        const isDownloadable = formData.get('is_downloadable') || 'only owner';
        
        const updateData = {
            dataset_id: datasetId,
            name: formData.get('name'),
            tags: formData.get('tags'),
            folder_uuid: folderUuid || null, // Allow null to remove folder
            team_uuid: formData.get('team_uuid'),
            dimensions: formData.get('dimensions'),
            preferred_dashboard: formData.get('preferred_dashboard'),
            is_public: isPublic,
            is_downloadable: isDownloadable
        };
        const newDriveLink = (formData.get('google_drive_link') ?? '').trim();
        if (newDriveLink) {
            updateData.google_drive_link = newDriveLink;
        }
        
        // If convert_to_idx is checked, set status to "conversion queued"
        if (convertToIdx) {
            updateData.status = 'conversion queued';
        }
        
        // Show loading state
        const submitBtn = form.querySelector('button[type="submit"]');
        const originalText = submitBtn.innerHTML;
        submitBtn.disabled = true;
        submitBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Saving...';
        
        try {
            const response = await fetch(`${getApiBasePath()}/update-dataset.php`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(updateData)
            });
            
            const data = await response.json();
            
            if (data.success) {
                // Show success message
                const alert = document.createElement('div');
                alert.className = 'alert alert-success alert-dismissible fade show mt-2';
                alert.innerHTML = `
                    <i class="fas fa-check-circle"></i> Dataset updated successfully!
                    <button type="button" class="btn-close" data-bs-dismiss="alert"></button>
                `;
                form.insertBefore(alert, form.firstChild);
                
                // Reload dataset details to show updated data
                setTimeout(() => {
                    this.loadDatasetDetails(datasetId);
                }, 1000);
            } else {
                throw new Error(data.error || 'Failed to update dataset');
            }
        } catch (error) {
            console.error('Error saving dataset changes:', error);
            const alert = document.createElement('div');
            alert.className = 'alert alert-danger alert-dismissible fade show mt-2';
            alert.innerHTML = `
                <i class="fas fa-exclamation-circle"></i> Error: ${this.escapeHtml(error.message)}
                <button type="button" class="btn-close" data-bs-dismiss="alert"></button>
            `;
            form.insertBefore(alert, form.firstChild);
        } finally {
            submitBtn.disabled = false;
            submitBtn.innerHTML = originalText;
        }
    }

    /**
     * Display error details
     */
    displayErrorDetails(error) {
        const detailsContainer = document.getElementById('datasetDetails');
        if (!detailsContainer) return;

        detailsContainer.innerHTML = `
            <div class="alert alert-danger">
                <i class="fas fa-exclamation-circle"></i>
                <strong>Error:</strong> ${error}
            </div>
        `;
    }

    /**
     * Load dashboard
     */
    async loadDashboard(datasetId, datasetName, datasetUuid, datasetServer, dashboardTypeOverride = null, datasetDetails = null) {
        const viewerContainer = document.getElementById('viewerContainer');
        if (!viewerContainer) return;

        // Show loading state
        viewerContainer.innerHTML = `
            <div class="text-center">
                <div class="spinner-border text-primary" role="status">
                    <span class="visually-hidden">Loading...</span>
                </div>
                <h5 class="mt-3">Loading Dashboard</h5>
                <p class="text-muted">Preparing visualization for ${datasetName}</p>
            </div>
        `;

        // Determine appropriate dashboard
        // Priority order:
        // 1. Explicit override (if provided)
        // 2. Dataset's preferred_dashboard field (from visstoredatas collection)
        // 3. Selected dashboard from viewer-toolbar dropdown
        // 4. Determine from dataset dimensions (if 4D)
        // 5. Fallback to OpenVisusSlice
        
        let selectedDashboard = dashboardTypeOverride;
        if (selectedDashboard && window.viewerManager?.resolveDashboardId) {
            selectedDashboard = window.viewerManager.resolveDashboardId(selectedDashboard) || selectedDashboard;
        }

        let datasetForSensor = datasetDetails || (this.currentDataset && this.currentDataset.details);
        if (!datasetForSensor || !datasetForSensor.uuid) {
            try {
                const response = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetId}`);
                const data = await response.json();
                if (data.success && data.dataset) {
                    datasetForSensor = data.dataset;
                    if (this.currentDataset) {
                        this.currentDataset.details = data.dataset;
                    }
                }
            } catch (error) {
                console.warn('Could not fetch dataset for ORNL strain routing:', error);
            }
        }

        // If no override, check dataset's preferred_dashboard field
        if (!selectedDashboard) {
            let dataset = datasetForSensor || datasetDetails;
            
            // If dataset details not provided, try to get from currentDataset or fetch
            if (!dataset && this.currentDataset && this.currentDataset.details) {
                dataset = this.currentDataset.details;
            }
            
            // If still no dataset, fetch it
            if (!dataset) {
                try {
                    const response = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetId}`);
                    const data = await response.json();
                    if (data.success && data.dataset) {
                        dataset = data.dataset;
                        // Cache it in currentDataset
                        if (this.currentDataset) {
                            this.currentDataset.details = dataset;
                        }
                    }
                } catch (error) {
                    console.warn('Could not fetch dataset details for dashboard selection:', error);
                }
            }
            
            // Check preferred_dashboard field (must be non-empty string)
            if (dataset && dataset.preferred_dashboard && dataset.preferred_dashboard.trim() !== '') {
                let preferredValue = dataset.preferred_dashboard.trim();
                
                // Normalize the preferred_dashboard value to match dashboard options
                // Map common variations to standard names
                const dashboardNormalizations = {
                    '4d_dashboard': '4D_Dashboard',
                    '4D_dashboard': '4D_Dashboard',
                    '4d_Dashboard': '4D_Dashboard',
                    'openvisus': 'OpenVisusSlice',
                    'OpenVisus': 'OpenVisusSlice',
                    'openvisusslice': 'OpenVisusSlice',
                    'volume explorer': 'VolumeExplorer',
                    'Volume Explorer': 'VolumeExplorer',
                    'volumeexplorer': 'VolumeExplorer',
                    '3d_plotly': '3DPlotly',  // Map to ID, not display name
                    '3D Plotly': '3DPlotly',
                    'plotly': '3DPlotly',
                    '3D Plotly Explorer': '3DPlotly',  // User might have selected this variation
                    '3d plotly explorer': '3DPlotly',
                    'ORNL CHESS Strain': 'ORNL_CHESS_strain',
                    'ornl chess strain': 'ORNL_CHESS_strain',
                    'ORNL_CHESS_strain': 'ORNL_CHESS_strain',
                    'S3 Browser': 'S3Browser',
                    's3 browser': 'S3Browser',
                    'S3Browser': 'S3Browser',
                    's3_browser': 'S3Browser'
                };
                
                // Check if we need to normalize
                const normalized = dashboardNormalizations[preferredValue.toLowerCase()] || dashboardNormalizations[preferredValue] || preferredValue;
                
                // Try to find matching dashboard in viewer-manager if available
                if (window.viewerManager && window.viewerManager.viewers) {
                    // Check if normalized value exists in viewers
                    const matchingViewer = Object.values(window.viewerManager.viewers).find(v => {
                        const vId = (v.id || '').toLowerCase();
                        const vType = (v.type || '').toLowerCase();
                        const vName = (v.name || '').toLowerCase();
                        const preferredLower = normalized.toLowerCase();
                        return vId === preferredLower || 
                               vType === preferredLower ||
                               vName === preferredLower ||
                               vId === preferredValue.toLowerCase() ||
                               vType === preferredValue.toLowerCase() ||
                               vName === preferredValue.toLowerCase();
                    });
                    
                    if (matchingViewer) {
                        selectedDashboard = matchingViewer.id || matchingViewer.type || normalized;
                        console.log('✅ Using preferred_dashboard (normalized):', preferredValue, '->', selectedDashboard);
                    } else {
                        selectedDashboard = normalized;
                        console.log('✅ Using preferred_dashboard (as-is):', selectedDashboard);
                    }
                } else {
                    selectedDashboard = normalized;
                    console.log('✅ Using preferred_dashboard (normalized, no viewer-manager):', preferredValue, '->', selectedDashboard);
                }
            } else if (dataset) {
                console.log('Dataset has no preferred_dashboard or it is empty:', dataset.preferred_dashboard);
            }
        }
        
        // If still no dashboard, check viewer-toolbar dropdown
        if (!selectedDashboard) {
            const viewerTypeSelect = document.getElementById('viewerType');
            if (viewerTypeSelect && viewerTypeSelect.value) {
                selectedDashboard = viewerTypeSelect.value;
                console.log('Using dashboard from viewer-toolbar:', selectedDashboard);
            }
        }
        
        // If still no dashboard, try to determine from dataset dimensions
        if (!selectedDashboard) {
            let dataset = datasetDetails || (this.currentDataset && this.currentDataset.details);
            if (dataset && dataset.dimensions) {
                const dimensions = dataset.dimensions || '';
                // If dataset is 4D, default to 4D_Dashboard
                if (dimensions.toUpperCase().includes('4D')) {
                    selectedDashboard = '4D_Dashboard';
                    console.log('Using 4D_Dashboard based on dimensions');
                }
            }
        }
        
        // Fallback default when nothing else selected
        if (!selectedDashboard) {
            selectedDashboard = this.isOrnlChessStrainDataset(datasetForSensor)
                ? 'ORNL_CHESS_strain'
                : 'OpenVisusSlice';
            console.log('Using default dashboard:', selectedDashboard);
        }

        if (selectedDashboard && window.viewerManager?.resolveDashboardId) {
            selectedDashboard = window.viewerManager.resolveDashboardId(selectedDashboard) || selectedDashboard;
        }
        
        // Load dashboard using viewer manager
        if (window.viewerManager) {
            window.viewerManager.loadDashboard(
                datasetId,
                datasetName,
                datasetUuid,
                datasetServer,
                selectedDashboard
            );
            return;
        }
        
        // Fallback: Load dashboard via URL
        const url = new URL(window.location);
        url.searchParams.set('dataset_id', datasetId);
        url.searchParams.set('dashboard', selectedDashboard);

        fetch(url.toString())
            .then(response => response.text())
            .then(html => {
                // Extract the dashboard content
                const parser = new DOMParser();
                const doc = parser.parseFromString(html, 'text/html');
                const dashboardContent = doc.querySelector('.dashboard-content');

                if (dashboardContent) {
                    viewerContainer.innerHTML = dashboardContent.outerHTML;
                } else {
                    viewerContainer.innerHTML = html;
                }
            })
            .catch(error => {
                console.error('Error loading dashboard:', error);
                viewerContainer.innerHTML = `
                    <div class="alert alert-danger">
                        <i class="fas fa-exclamation-circle"></i>
                        <strong>Error:</strong> Failed to load dashboard
                    </div>
                `;
            });
    }

    /**
     * View dataset
     */
    viewDataset(datasetId) {
        if (this.currentDataset) {
            this.loadDashboard(this.currentDataset.id, this.currentDataset.name, this.currentDataset.uuid, this.currentDataset.server);
        }
    }

    /**
     * True when this dataset is ORNL CHESS strain JSON (no other portal dashboard should open it).
     */
    isOrnlChessStrainDataset(dataset) {
        if (!dataset || typeof dataset !== 'object') {
            return false;
        }
        const raw = String(dataset.sensor || '').trim();
        const norm = raw.toUpperCase().replace(/\s+/g, '_');
        return norm === 'ORNL_CHESS_STRAIN';
    }

    /**
     * First remote/local link field suitable for ORNL strain JSON (S3/HTTP or *.json).
     */
    pickStrainJsonRemoteLink(dataset) {
        if (!dataset || typeof dataset !== 'object') {
            return '';
        }
        const fields = ['viewer_url', 'download_url', 'google_drive_link', 'source_path'];
        for (const f of fields) {
            const u = String(dataset[f] || '').trim();
            if (!u) {
                continue;
            }
            const low = u.toLowerCase();
            if (low.endsWith('.json') || low.includes('.json?') || low.startsWith('s3://')
                || low.startsWith('http://') || low.startsWith('https://')) {
                return u;
            }
        }
        return '';
    }

    /**
     * Smart dashboard selection based on dataset dimension and user preferences
     * 
     * PRIORITY ORDER:
     * 1. Dataset dimension compatibility (filter dashboards by supported_dimensions)
     * 2. Single compatible dashboard (if only one matches dimension, use it)
     * 3. User's preferred_dashboard (if compatible with dimension)
     * 4. DarkMatter for IDX sensor when registered (Nexus-style portal default)
     * 5. OpenVisusSlice (most general dashboard, works with all dimensions)
     * 6. First available compatible dashboard (as last resort)
     * 
     * @param {string} datasetId - Dataset ID
     * @param {string} datasetUuid - Dataset UUID
     * @param {string} preferredDashboardId - User's preferred dashboard ID (optional)
     * @returns {Promise<string>} Selected dashboard ID
     */
    async selectDashboardForDataset(datasetId, datasetUuid, preferredDashboardId = null) {
        let ornlStrainDataset = false;
        let portalDatasetSensor = '';
        try {
            const normalizePreferredDashboardId = (preferredValue) => {
                const raw = String(preferredValue || '').trim();
                if (!raw) return null;
                const dashboardNameMapping = {
                    '4D_Dashboard': '4d_dashboardLite',
                    '4d_dashboard': '4d_dashboardLite',
                    '4D_dashboard': '4d_dashboardLite',
                    'Magicscan': 'magicscan',
                    'magicscan': 'magicscan',
                    '3D Plotly Explorer': '3DPlotly',
                    '3D Plotly Dashboard': '3DPlotly',
                    '3d plotly explorer': '3DPlotly',
                    '3d plotly dashboard': '3DPlotly',
                    '3D Plotly': '3DPlotly',
                    '3d plotly': '3DPlotly',
                    'plotly': '3DPlotly',
                    '3D VTK Dashboard': '3DVTK',
                    '3d vtk dashboard': '3DVTK',
                    '3D VTK': '3DVTK',
                    '3d vtk': '3DVTK',
                    '4D Dashboard (New)': '4d_dashboardLite',
                    '4D Dashboard': '4d_dashboardLite',
                    '4d dashboard (new)': '4d_dashboardLite',
                    '4d dashboard': '4d_dashboardLite',
                    'OpenVisus Slice Dashboard': 'OpenVisusSlice',
                    'openvisus slice dashboard': 'OpenVisusSlice',
                    'OpenVisus Slice': 'OpenVisusSlice',
                    'openvisus slice': 'OpenVisusSlice',
                    'openvisus': 'OpenVisusSlice',
                    'Volume Explorer': 'VolumeExplorer',
                    'volume explorer': 'VolumeExplorer',
                    'VolumeExplorer': 'VolumeExplorer',
                    'Dark Matter Dashboard': 'DarkMatter',
                    'dark matter dashboard': 'DarkMatter',
                    'Dark Matter': 'DarkMatter',
                    'dark matter': 'DarkMatter',
                    'DarkMatter Dashboard': 'DarkMatter',
                    'darkmatter dashboard': 'DarkMatter',
                    'DarkMatter': 'DarkMatter',
                    'darkmatter': 'DarkMatter',
                    'MagicScan Dashboard': 'magicscan',
                    'magicscan dashboard': 'magicscan',
                    'MagicScan': 'magicscan',
                    'ORNL CHESS Strain': 'ORNL_CHESS_strain',
                    'ornl chess strain': 'ORNL_CHESS_strain',
                    'ORNL_CHESS_strain': 'ORNL_CHESS_strain',
                    'S3 Browser': 'S3Browser',
                    's3 browser': 'S3Browser',
                    'S3Browser': 'S3Browser',
                    's3_browser': 'S3Browser'
                };
                return dashboardNameMapping[raw] || dashboardNameMapping[raw.toLowerCase()] || raw;
            };

            try {
                const detRes = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${encodeURIComponent(datasetId)}`);
                if (detRes.ok) {
                    const detData = await detRes.json();
                    const rawSensor = String(detData.dataset?.sensor || '').trim();
                    portalDatasetSensor = rawSensor.toUpperCase().replace(/\s+/g, '_');
                    ornlStrainDataset = portalDatasetSensor === 'ORNL_CHESS_STRAIN';
                }
            } catch (e) {
                console.warn('Could not read sensor for dashboard routing:', e);
            }

            const preferredNormalized = normalizePreferredDashboardId(preferredDashboardId);
            if (preferredNormalized) {
                console.log(`✅ Using preferred dashboard override: ${preferredDashboardId} -> ${preferredNormalized}`);
                return preferredNormalized;
            }

            if (ornlStrainDataset) {
                console.log('✅ ORNL_CHESS_STRAIN dataset → default ORNL_CHESS_strain (S3 Browser available in dropdown)');
                return 'ORNL_CHESS_strain';
            }

            // Step 1: Get dataset dimension
            const datasetDimension = await this.getDatasetDimension(datasetId, datasetUuid);
            console.log(`📊 Dataset dimension: ${datasetDimension}D`);
            
            if (!datasetDimension) {
                const preferredOnUnknownDim = normalizePreferredDashboardId(preferredDashboardId);
                if (preferredOnUnknownDim) {
                    console.log(`✅ Using preferred dashboard when dimension unavailable: ${preferredOnUnknownDim}`);
                    return preferredOnUnknownDim;
                }
                if (portalDatasetSensor === 'IDX' && window.viewerManager?.viewers?.DarkMatter) {
                    console.log('✅ Dimension unknown: using DarkMatter for IDX (default over OpenVisusSlice)');
                    return 'DarkMatter';
                }
                console.warn('⚠️ Could not determine dataset dimension, using OpenVisusSlice as default/general dashboard');
                if (window.viewerManager && window.viewerManager.viewers && window.viewerManager.viewers['OpenVisusSlice']) {
                    return 'OpenVisusSlice';
                }
                const viewerType = document.getElementById('viewerType');
                return viewerType ? viewerType.value : (Object.keys(window.viewerManager.viewers)[0] || 'OpenVisusSlice');
            }
            
            // Step 2: Get all dashboards and filter by supported dimensions
            const compatibleDashboards = await this.getCompatibleDashboards(datasetDimension, datasetId);
            console.log(`✅ Found ${compatibleDashboards.length} compatible dashboard(s) for ${datasetDimension}D:`, compatibleDashboards.map(d => d.id));
            
            if (compatibleDashboards.length === 0) {
                console.warn(`⚠️ No dashboards found for ${datasetDimension}D, using OpenVisusSlice as default/general dashboard`);
                if (window.viewerManager && window.viewerManager.viewers && window.viewerManager.viewers['OpenVisusSlice']) {
                    return 'OpenVisusSlice';
                }
                const viewerType = document.getElementById('viewerType');
                return viewerType ? viewerType.value : (Object.keys(window.viewerManager.viewers)[0] || 'OpenVisusSlice');
            }
            
            // Step 3: If only one compatible dashboard, use it
            if (compatibleDashboards.length === 1) {
                console.log(`✅ Only one compatible dashboard, selecting: ${compatibleDashboards[0].id}`);
                return compatibleDashboards[0].id;
            }
            
            // Step 4: Multiple dashboards - check user preference
            if (preferredDashboardId) {
                // Map old dashboard names and display names to dashboard IDs for backwards compatibility
                // This should match what users see in the upload dropdown
                const dashboardNameMapping = {
                    // Old dashboard IDs
                    '4D_Dashboard': '4d_dashboardLite',
                    '4d_dashboard': '4d_dashboardLite',
                    '4D_dashboard': '4d_dashboardLite',
                    'Magicscan': 'magicscan',
                    'magicscan': 'magicscan',
                    // Display names to IDs (from dashboards-list.json)
                    '3D Plotly Explorer': '3DPlotly',
                    '3D Plotly Dashboard': '3DPlotly',
                    '3d plotly explorer': '3DPlotly',
                    '3d plotly dashboard': '3DPlotly',
                    '3D Plotly': '3DPlotly',
                    '3d plotly': '3DPlotly',
                    'plotly': '3DPlotly',
                    '3D VTK Dashboard': '3DVTK',
                    '3d vtk dashboard': '3DVTK',
                    '3D VTK': '3DVTK',
                    '3d vtk': '3DVTK',
                    '4D Dashboard (New)': '4d_dashboardLite',
                    '4D Dashboard': '4d_dashboardLite',
                    '4d dashboard (new)': '4d_dashboardLite',
                    '4d dashboard': '4d_dashboardLite',
                    'OpenVisus Slice Dashboard': 'OpenVisusSlice',
                    'openvisus slice dashboard': 'OpenVisusSlice',
                    'OpenVisus Slice': 'OpenVisusSlice',
                    'openvisus slice': 'OpenVisusSlice',
                    'openvisus': 'OpenVisusSlice',
                    'Volume Explorer': 'VolumeExplorer',
                    'volume explorer': 'VolumeExplorer',
                    'VolumeExplorer': 'VolumeExplorer',
                    'Dark Matter Dashboard': 'DarkMatter',
                    'dark matter dashboard': 'DarkMatter',
                    'Dark Matter': 'DarkMatter',
                    'dark matter': 'DarkMatter',
                    'DarkMatter Dashboard': 'DarkMatter',
                    'darkmatter dashboard': 'DarkMatter',
                    'DarkMatter': 'DarkMatter',
                    'darkmatter': 'DarkMatter',
                    'MagicScan Dashboard': 'magicscan',
                    'magicscan dashboard': 'magicscan',
                    'MagicScan': 'magicscan',
                    'magicscan': 'magicscan',
                    'ORNL CHESS Strain': 'ORNL_CHESS_strain',
                    'ornl chess strain': 'ORNL_CHESS_strain',
                    'ORNL_CHESS_strain': 'ORNL_CHESS_strain'
                };
                
                // Try mapped name first (check both original and lowercase)
                let mappedName = dashboardNameMapping[preferredDashboardId];
                if (!mappedName) {
                    mappedName = dashboardNameMapping[preferredDashboardId.toLowerCase()];
                }
                if (!mappedName) {
                    mappedName = preferredDashboardId;
                }
                mappedName = normalizePreferredDashboardId(mappedName) || mappedName;
                
                // Try multiple matching strategies
                const preferredDashboard = compatibleDashboards.find(d => {
                    const dId = (d.id || '').toLowerCase();
                    const dName = (d.name || '').toLowerCase();
                    const dDisplayName = (d.display_name || '').toLowerCase();
                    const preferredLower = preferredDashboardId.toLowerCase();
                    const mappedLower = mappedName.toLowerCase();
                    
                    // Try exact ID match
                    if (dId === mappedLower || dId === preferredLower) {
                        return true;
                    }
                    // Try name match
                    if (dName === preferredLower || dName === mappedLower) {
                        return true;
                    }
                    // Try display name match
                    if (dDisplayName === preferredLower || dDisplayName === mappedLower) {
                        return true;
                    }
                    // Try partial match (e.g., "3D Plotly Explorer" contains "plotly")
                    if (preferredLower.includes('plotly') && (dId.includes('plotly') || dId === '3dplotly')) {
                        return true;
                    }
                    if (preferredLower.includes('vtk') && dId.includes('vtk')) {
                        return true;
                    }
                    if ((preferredLower.includes('4d') || preferredLower.includes('4 d')) && dId.includes('dashboard')) {
                        return true;
                    }
                    if ((preferredLower.includes('openvisus') || preferredLower.includes('slice')) && dId.includes('openvisus')) {
                        return true;
                    }
                    if ((preferredLower.includes('magic') || preferredLower.includes('scan')) && dId.includes('magic')) {
                        return true;
                    }
                    return false;
                });
                
                if (preferredDashboard) {
                    console.log(`✅ User preference found and compatible: ${preferredDashboardId} -> ${preferredDashboard.id}`);
                    return preferredDashboard.id;
                } else {
                    console.log(`⚠️ User preferred dashboard (${preferredDashboardId}) not found in compatible dashboards for ${datasetDimension}D, selecting from available options`);
                }
            }
            
            // Step 5: No preference or preference not compatible — prefer Dark Matter for IDX when available
            if (portalDatasetSensor === 'IDX') {
                const dmPick = compatibleDashboards.find(d => (d.id || '').toLowerCase() === 'darkmatter');
                if (dmPick && window.viewerManager?.viewers?.DarkMatter) {
                    console.log('✅ Selected DarkMatter for IDX dataset (portal default over OpenVisusSlice)');
                    return 'DarkMatter';
                }
            }

            // Otherwise prioritize OpenVisusSlice as the most general dashboard
            // Priority order:
            // 1. OpenVisusSlice (most general, works with all dimensions)
            // 2. Other compatible dashboards that exist in viewerManager
            // 3. First compatible dashboard as last resort
            
            // First, try to find OpenVisusSlice in compatible dashboards
            let selectedDashboard = compatibleDashboards.find(d => {
                const dashboardId = (d.id || '').toLowerCase();
                return dashboardId === 'openvisusslice' || dashboardId === 'openvisus' || dashboardId === 'openvisusslice';
            });
            
            // If OpenVisusSlice is compatible and available, use it
            if (selectedDashboard) {
                // Verify it exists in viewerManager
                if (window.viewerManager && window.viewerManager.viewers) {
                    if (window.viewerManager.viewers[selectedDashboard.id]) {
                        console.log(`✅ Selected OpenVisusSlice as general/default dashboard: ${selectedDashboard.id}`);
                        return selectedDashboard.id;
                    }
                } else {
                    // viewerManager not available, but we found it in compatible list
                    console.log(`✅ Selected OpenVisusSlice as general/default dashboard: ${selectedDashboard.id}`);
                    return selectedDashboard.id;
                }
            }
            
            // If OpenVisusSlice not compatible or not found, pick first available compatible dashboard
            // Validate that the selected dashboard actually exists in viewerManager
            selectedDashboard = compatibleDashboards.find(d => {
                // Check if dashboard exists in viewerManager
                if (window.viewerManager && window.viewerManager.viewers) {
                    return window.viewerManager.viewers[d.id] !== undefined;
                }
                return true;  // If viewerManager not available, assume it exists
            }) || compatibleDashboards[0];  // Fallback to first if none found in viewerManager
            
            if (selectedDashboard) {
                console.log(`✅ Selected dashboard: ${selectedDashboard.id} (${selectedDashboard.display_name})`);
                return selectedDashboard.id;
            } else {
                console.warn(`⚠️ No valid dashboard found in viewerManager, using first compatible`);
                return compatibleDashboards[0].id;
            }
            
        } catch (error) {
            console.error('❌ Error in smart dashboard selection:', error);
            if (ornlStrainDataset) {
                console.log('✅ ORNL strain fallback after selection error');
                return 'ORNL_CHESS_strain';
            }
            // Fallback to OpenVisusSlice as the most general/default dashboard
            if (window.viewerManager && window.viewerManager.viewers && window.viewerManager.viewers['OpenVisusSlice']) {
                console.log('✅ Using OpenVisusSlice as fallback default dashboard');
                return 'OpenVisusSlice';
            }
            // Last resort: toolbar selector or first available
            const viewerType = document.getElementById('viewerType');
            return viewerType ? viewerType.value : (Object.keys(window.viewerManager.viewers)[0] || 'OpenVisusSlice');
        }
    }

    /**
     * Get dataset dimension by checking nexus file or dataset metadata
     * @param {string} datasetId - Dataset ID
     * @param {string} datasetUuid - Dataset UUID
     * @returns {Promise<number|null>} Dataset dimension (1, 2, 3, or 4) or null if cannot determine
     */
    async getDatasetDimension(datasetId, datasetUuid) {
        try {
            // Try to get dimension from dataset details using dataset_id (not uuid)
            console.log(`🔍 Fetching dimension for dataset_id: ${datasetId}, uuid: ${datasetUuid}`);
            const response = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetId}`);
            
            if (!response.ok) {
                console.warn(`⚠️ dataset-details.php returned status ${response.status}`);
                return null;
            }
            
            const data = await response.json();
            console.log('🔍 Raw API response:', data);
            console.log('🔍 Response success:', data.success);
            console.log('🔍 Response has dataset:', !!data.dataset);
            
            if (data.success && data.dataset) {
                // Debug: log what's in the dataset object
                console.log('🔍 Dataset object keys:', Object.keys(data.dataset));
                console.log('🔍 Dataset dimensions field:', data.dataset.dimensions, 'type:', typeof data.dataset.dimensions);
                console.log('🔍 Full dataset object:', JSON.stringify(data.dataset, null, 2));
                
                // Check if dimensions is stored in metadata (field is "dimensions" plural, format is "4D", "3D", etc.)
                if (data.dataset.dimensions) {
                    // Parse dimensions string (e.g., "4D", "3D", "2D", "1D") to extract number
                    const dimensionsStr = String(data.dataset.dimensions).trim().toUpperCase();
                    console.log('🔍 Parsing dimensions string:', dimensionsStr);
                    const dimensionMatch = dimensionsStr.match(/(\d+)D?/);
                    if (dimensionMatch && dimensionMatch[1]) {
                        const dimension = parseInt(dimensionMatch[1]);
                        if (dimension >= 1 && dimension <= 4) {
                            console.log(`✅ Found dimension from dataset.dimensions: ${dimensionsStr} -> ${dimension}D`);
                            return dimension;
                        } else {
                            console.warn(`⚠️ Dimension out of range: ${dimension} (expected 1-4)`);
                        }
                    } else {
                        console.warn(`⚠️ Could not parse dimension from: ${dimensionsStr}`);
                    }
                } else {
                    console.log('⚠️ Dataset.dimensions field is missing or empty');
                }
                
                // Also check for singular "dimension" field (for backwards compatibility)
                if (data.dataset.dimension) {
                    const dim = parseInt(data.dataset.dimension);
                    if (dim >= 1 && dim <= 4) {
                        console.log(`✅ Found dimension from dataset.dimension: ${dim}D`);
                        return dim;
                    }
                }
                
                // Try to get dimension from API endpoint that can read nexus file
                try {
                    const uuidForDimension = (() => {
                        const raw = String(datasetUuid || '').trim();
                        const lower = raw.toLowerCase();
                        const isHttp = lower.startsWith('http://') || lower.startsWith('https://');
                        const isModVisus = this.isModVisusHttpLink(raw);
                        if (isHttp && !isModVisus) {
                            // Defensive guard: non-mod_visus HTTP links should not be used as uuid.
                            return String(datasetId || '').trim();
                        }
                        return raw;
                    })();
                    console.log(`🔍 Trying get_dataset_dimension.php for uuid: ${uuidForDimension}`);
                    const dimensionResponse = await fetch(`${getApiBasePath()}/get_dataset_dimension.php?uuid=${encodeURIComponent(uuidForDimension)}`);
                    if (dimensionResponse.ok) {
                        const dimensionData = await dimensionResponse.json();
                        console.log('🔍 get_dataset_dimension.php response:', dimensionData);
                        if (dimensionData.success && dimensionData.dimension) {
                            const dim = parseInt(dimensionData.dimension);
                            if (dim >= 1 && dim <= 4) {
                                console.log(`✅ Found dimension from get_dataset_dimension.php: ${dim}D`);
                                return dim;
                            }
                        }
                    } else {
                        console.warn(`⚠️ get_dataset_dimension.php returned status ${dimensionResponse.status}`);
                    }
                } catch (dimError) {
                    // API endpoint might not exist yet, continue with other methods
                    console.log('⚠️ Dimension API endpoint error:', dimError.message);
                }
                
                // Try to infer from file structure or names
                // This is a fallback - ideally dimension should be stored in metadata
                if (data.dataset.files && Array.isArray(data.dataset.files)) {
                    // Look for .nxs files
                    const nxsFiles = data.dataset.files.filter(f => f.name && f.name.endsWith('.nxs'));
                    if (nxsFiles.length > 0) {
                        // Could try to read nexus file header, but that's expensive
                        // For now, return null and let system use default
                    }
                }
            } else {
                console.warn('⚠️ API response missing success or dataset:', { success: data.success, hasDataset: !!data.dataset });
            }
            
            return null;
        } catch (error) {
            console.error('Error getting dataset dimension:', error);
            return null;
        }
    }

    /**
     * Get dashboards compatible with a given dimension
     * @param {number} dimension - Dataset dimension (1, 2, 3, or 4)
     * @param {string|null} datasetId - When set, ORNL_CHESS_STRAIN datasets only see the strain dashboard
     * @returns {Promise<Array>} Array of compatible dashboard objects
     */
    async getCompatibleDashboards(dimension, datasetId = null) {
        try {
            // Load dashboard registry
            const dashResponse = await fetch(`${getApiBasePath()}/dashboards.php`);
            const dashData = await dashResponse.json();
            
            if (!dashData.success) {
                console.warn('⚠️ Could not load dashboard registry');
                return [];
            }
            
            // dashData.dashboards might be an array or object
            const dashboards = Array.isArray(dashData.dashboards) 
                ? dashData.dashboards 
                : Object.entries(dashData.dashboards || {}).map(([id, dash]) => ({ id, ...dash }));

            if (datasetId) {
                try {
                    const detRes = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${encodeURIComponent(datasetId)}`);
                    if (detRes.ok) {
                        const detData = await detRes.json();
                        const rawSensor = String(detData.dataset?.sensor || '').trim();
                        const sensor = rawSensor.toUpperCase().replace(/\s+/g, '_');
                        if (sensor === 'ORNL_CHESS_STRAIN') {
                            const strain = dashboards.find(d => (d.id || d.name) === 'ORNL_CHESS_strain' && d.enabled);
                            if (strain) {
                                const dashboardId = strain.id || strain.name;
                                return [{
                                    id: dashboardId,
                                    name: strain.name || dashboardId,
                                    display_name: strain.display_name || strain.name || dashboardId,
                                    config: strain.config || null,
                                    supported_dimensions: strain.supported_dimensions || strain.config?.supported_dimensions || [],
                                }];
                            }
                            return [];
                        }
                    }
                } catch (e) {
                    console.warn('getCompatibleDashboards: could not read sensor', e);
                }
            }
            
            const dimensionStr = `${dimension}D`;
            const compatibleDashboards = [];
            
            // Check each dashboard's supported_dimensions
            for (const dashboard of dashboards) {
                const dashboardId = dashboard.id || dashboard.name;
                if (!dashboardId || !dashboard.enabled) {
                    continue; // Skip disabled dashboards or those without ID
                }
                
                // IMPORTANT: Only include dashboards that actually exist in viewerManager
                // This ensures backwards compatibility - old dashboards won't be selected
                if (window.viewerManager && window.viewerManager.viewers) {
                    if (!window.viewerManager.viewers[dashboardId]) {
                        // Dashboard not in viewerManager - skip it (it's been removed/renamed)
                        console.log(`⚠️ Skipping ${dashboardId} - not found in viewerManager (may have been removed)`);
                        continue;
                    }
                }
                
                // Check supported_dimensions from the dashboard registry response
                // The dashboards.php API should already include this info in the dashboard object
                // If not available, we'll include all dashboards that are in viewerManager
                // (fallback for dashboards without explicit dimension restrictions)
                const supportedDimensions = dashboard.supported_dimensions || dashboard.config?.supported_dimensions || [];
                
                // If no supported_dimensions specified, assume dashboard supports all dimensions
                // Otherwise, check if it supports the dataset dimension
                if (supportedDimensions.length === 0 || supportedDimensions.includes(dimensionStr)) {
                    compatibleDashboards.push({
                        id: dashboardId,
                        name: dashboard.name || dashboardId,
                        display_name: dashboard.display_name || dashboard.name || dashboardId,
                        config: dashboard.config || null,
                        supported_dimensions: supportedDimensions
                    });
                } else {
                    console.log(`⚠️ Dashboard ${dashboardId} does not support ${dimensionStr} (supports: ${supportedDimensions.join(', ')})`);
                }
            }
            
            // Sort by display name for consistent ordering
            compatibleDashboards.sort((a, b) => a.display_name.localeCompare(b.display_name));
            
            return compatibleDashboards;
            
        } catch (error) {
            console.error('Error getting compatible dashboards:', error);
            return [];
        }
    }

    /**
     * Share dataset - shows share interface
     */
    async shareDataset(datasetId) {
        await this.ensureUserContext();
        const details = this.currentDatasetDetails || this.currentDataset;
        const datasetUuid = this.currentDataset?.uuid || details?.uuid || datasetId;
        const datasetName = this.currentDataset?.name || details?.name || 'Dataset';
        const canManageSharing = !details || this.isDatasetOwner(details);
        this.showShareInterface(datasetUuid, datasetName, { canManageSharing });
    }
    
    /**
     * Fetch a dashboard URL from the server (includes full remote credentials for share links).
     * Falls back to client-side generateDashboardUrl when the API is unavailable.
     */
    async fetchDashboardShareUrl(datasetId, dashboardType) {
        const params = new URLSearchParams({
            dataset_id: String(datasetId),
            dashboard: String(dashboardType || ''),
            origin: window.location.origin,
        });
        const response = await fetch(`${getApiBasePath()}/dashboard-link.php?${params.toString()}`);
        const data = await response.json().catch(() => ({}));
        if (response.ok && data.success && data.url) {
            if (/([?&](access_key|secret_key)=)\.\.\./i.test(data.url)) {
                throw new Error(
                    'Share link still has placeholder credentials. Re-save the dataset S3 link with keys, or deploy the latest portal API.'
                );
            }
            return data.url;
        }
        if (response.status === 404) {
            throw new Error(
                'dashboard-link.php is not available on this server (404). Deploy the latest SC_Web files, then try again.'
            );
        }
        const err = data.error || data.message || `HTTP ${response.status}`;
        throw new Error(err);
    }

    /**
     * Copy dashboard link to clipboard
     */
    async copyDashboardLink(datasetId, buttonData = {}) {
        try {
            // Get dataset details
            let dataset = this.currentDataset?.details || this.currentDataset;
            
            // If we don't have full details, fetch them
            if (!dataset || !dataset.uuid) {
                // Use button data if available
                if (buttonData.uuid) {
                    dataset = {
                        uuid: buttonData.uuid,
                        name: buttonData.name || 'Dataset',
                        server: buttonData.server || '',
                        preferred_dashboard: this.currentDataset?.details?.preferred_dashboard
                    };
                } else {
                    const response = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetId}`);
                    const data = await response.json();
                    if (data.success && data.dataset) {
                        dataset = data.dataset;
                    } else {
                        throw new Error('Failed to fetch dataset details');
                    }
                }
            }
            
            const datasetName = dataset.name || buttonData.name || 'Dataset';
            const resolvedConnection = this.resolveDatasetConnection({
                ...dataset,
                uuid: dataset.uuid || buttonData.uuid || datasetId,
                server: dataset.server || buttonData.server || '',
                google_drive_link: dataset.google_drive_link || this.currentDataset?.details?.google_drive_link || ''
            });
            const datasetUuid = resolvedConnection.effectiveUuid || dataset.uuid || buttonData.uuid || datasetId;
            const datasetServer = resolvedConnection.datasetServer || dataset.server || buttonData.server || 'false';
            
            // Determine the default dashboard
            // Priority: 1. Currently loaded dashboard (from viewerManager), 2. Toolbar selector, 3. dataset.preferred_dashboard, 4. smart selection, 5. OpenVisusSlice
            let dashboardType = null;
            
            // First, try to get the currently loaded dashboard from viewerManager
            if (window.viewerManager && window.viewerManager.currentDashboard) {
                dashboardType = window.viewerManager.currentDashboard;
                console.log('Using dashboard from viewerManager.currentDashboard:', dashboardType);
            }
            
            // If not available, try the toolbar selector
            if (!dashboardType) {
                const viewerTypeSelect = document.getElementById('viewerType');
                if (viewerTypeSelect && viewerTypeSelect.value) {
                    dashboardType = viewerTypeSelect.value;
                    console.log('Using dashboard from toolbar selector:', dashboardType);
                }
            }
            
            // If not available, try preferred_dashboard (but normalize it to dashboard ID)
            if (!dashboardType && dataset.preferred_dashboard && dataset.preferred_dashboard.trim() !== '') {
                const preferredValue = dataset.preferred_dashboard.trim();
                console.log('Using preferred_dashboard:', preferredValue);
                
                // Normalize preferred_dashboard display name to dashboard ID
                // Map display names to dashboard IDs
                const dashboardNameToId = {
                    '3D Plotly Explorer': '3DPlotly',
                    '3D Plotly Dashboard': '3DPlotly',
                    '3d plotly explorer': '3DPlotly',
                    '3d plotly dashboard': '3DPlotly',
                    '3D Plotly': '3DPlotly',
                    '3d plotly': '3DPlotly',
                    'plotly': '3DPlotly',
                    '3D VTK Dashboard': '3DVTK',
                    '3d vtk dashboard': '3DVTK',
                    '3D VTK': '3DVTK',
                    '3d vtk': '3DVTK',
                    '4D Dashboard (New)': '4d_dashboardLite',
                    '4D Dashboard': '4d_dashboardLite',
                    '4d dashboard (new)': '4d_dashboardLite',
                    '4d dashboard': '4d_dashboardLite',
                    '4D Dashboard': '4d_dashboardLite',
                    '4d_dashboardLite': '4d_dashboardLite',  // Direct ID match
                    '4D_dashboardLite': '4d_dashboardLite',
                    'OpenVisus Slice Dashboard': 'OpenVisusSlice',
                    'openvisus slice dashboard': 'OpenVisusSlice',
                    'OpenVisus Slice': 'OpenVisusSlice',
                    'openvisus slice': 'OpenVisusSlice',
                    'openvisus': 'OpenVisusSlice',
                    'Volume Explorer': 'VolumeExplorer',
                    'volume explorer': 'VolumeExplorer',
                    'VolumeExplorer': 'VolumeExplorer',
                    'OpenVisusSlice': 'OpenVisusSlice',  // Direct ID match
                    'MagicScan Dashboard': 'magicscan',
                    'magicscan dashboard': 'magicscan',
                    'MagicScan': 'magicscan',
                    'magicscan': 'magicscan',  // Direct ID match
                    'ORNL CHESS Strain': 'ORNL_CHESS_strain',
                    'ornl chess strain': 'ORNL_CHESS_strain',
                    'ORNL_CHESS_strain': 'ORNL_CHESS_strain'
                };
                
                // Try direct mapping first (exact match, then case-insensitive)
                dashboardType = dashboardNameToId[preferredValue] || dashboardNameToId[preferredValue.toLowerCase()];
                
                // If still not found and preferredValue looks like a dashboard ID, use it directly
                if (!dashboardType && (preferredValue.includes('_') || preferredValue.match(/^[A-Z][a-zA-Z0-9_]+$/))) {
                    dashboardType = preferredValue;
                    console.log('Using preferred_dashboard as direct dashboard ID:', dashboardType);
                }
                
                // If not found, try to find in viewerManager by name
                if (!dashboardType && window.viewerManager && window.viewerManager.viewers) {
                    const preferredLower = preferredValue.toLowerCase();
                    const matchingViewer = Object.values(window.viewerManager.viewers).find(v => {
                        const vId = (v.id || '').toLowerCase();
                        const vName = (v.name || '').toLowerCase();
                        const vDisplayName = (v.display_name || '').toLowerCase();
                        // Try exact match first
                        if (vName === preferredLower || vDisplayName === preferredLower) {
                            return true;
                        }
                        // Try partial match
                        if (vName.includes(preferredLower) || preferredLower.includes(vName) ||
                            vDisplayName.includes(preferredLower) || preferredLower.includes(vDisplayName)) {
                            return true;
                        }
                        // Try matching "plotly" to "3DPlotly", "3d plotly" to "3DPlotly", etc.
                        if (preferredLower.includes('plotly') && (vId.includes('plotly') || vId === '3dplotly')) {
                            return true;
                        }
                        return false;
                    });
                    
                    if (matchingViewer) {
                        dashboardType = matchingViewer.id;
                        console.log('Found matching viewer by name:', preferredValue, '->', dashboardType);
                    }
                }
            }
            
            // If still no dashboard, use smart selection
            if (!dashboardType) {
                try {
                    dashboardType = await this.selectDashboardForDataset(datasetId, datasetUuid, null);
                    console.log('Using smart-selected dashboard:', dashboardType);
                } catch (error) {
                    console.warn('Smart selection failed, using default:', error);
                    dashboardType = this.isOrnlChessStrainDataset(dataset) ? 'ORNL_CHESS_strain' : 'OpenVisusSlice';
                }
            }
            
            // Final fallback
            if (!dashboardType) {
                dashboardType = this.isOrnlChessStrainDataset(dataset) ? 'ORNL_CHESS_strain' : 'OpenVisusSlice';
            }

            if (this.isOrnlChessStrainDataset(dataset)) {
                dashboardType = 'ORNL_CHESS_strain';
            }
            
            console.log('Final dashboard type for URL generation:', dashboardType);

            const dashboardUrl = await this.fetchDashboardShareUrl(datasetId, dashboardType);
            
            // Copy to clipboard
            await navigator.clipboard.writeText(dashboardUrl);
            
            // Show success feedback
            const button = document.querySelector(`[data-action="copy-dashboard-link"][data-dataset-id="${datasetId}"]`);
            if (button) {
                const originalHTML = button.innerHTML;
                button.innerHTML = '<i class="fas fa-check"></i> Copied!';
                button.classList.remove('btn-outline-info');
                button.classList.add('btn-success');
                setTimeout(() => {
                    button.innerHTML = originalHTML;
                    button.classList.remove('btn-success');
                    button.classList.add('btn-outline-info');
                }, 2000);
            }
            
            // Also show a toast/alert
            console.log('Dashboard link copied to clipboard:', dashboardUrl);
        } catch (error) {
            console.error('Error copying dashboard link:', error);
            alert(error.message || 'Failed to copy dashboard link. Please try again.');
        }
    }
    
    /**
     * Open dashboard link in a new tab
     */
    async openDashboardLink(datasetId, buttonData = {}) {
        try {
            // Get dataset details
            let dataset = this.currentDataset?.details || this.currentDataset;
            
            // If we don't have full details, fetch them
            if (!dataset || !dataset.uuid) {
                // Use button data if available
                if (buttonData.uuid) {
                    dataset = {
                        uuid: buttonData.uuid,
                        name: buttonData.name || 'Dataset',
                        server: buttonData.server || '',
                        preferred_dashboard: this.currentDataset?.details?.preferred_dashboard
                    };
                } else {
                    const response = await fetch(`${getApiBasePath()}/dataset-details.php?dataset_id=${datasetId}`);
                    const data = await response.json();
                    if (data.success && data.dataset) {
                        dataset = data.dataset;
                    } else {
                        throw new Error('Failed to fetch dataset details');
                    }
                }
            }
            
            const datasetName = dataset.name || buttonData.name || 'Dataset';
            const resolvedConnection = this.resolveDatasetConnection({
                ...dataset,
                uuid: dataset.uuid || buttonData.uuid || datasetId,
                server: dataset.server || buttonData.server || '',
                google_drive_link: dataset.google_drive_link || this.currentDataset?.details?.google_drive_link || ''
            });
            const datasetUuid = resolvedConnection.effectiveUuid || dataset.uuid || buttonData.uuid || datasetId;
            const datasetServer = resolvedConnection.datasetServer || dataset.server || buttonData.server || 'false';
            
            // Determine the default dashboard (same logic as copyDashboardLink)
            let dashboardType = null;
            
            // First, try to get the currently loaded dashboard from viewerManager
            if (window.viewerManager && window.viewerManager.currentDashboard) {
                dashboardType = window.viewerManager.currentDashboard;
            }
            
            // If not available, try the toolbar selector
            if (!dashboardType) {
                const viewerTypeSelect = document.getElementById('viewerType');
                if (viewerTypeSelect && viewerTypeSelect.value) {
                    dashboardType = viewerTypeSelect.value;
                }
            }
            
            // If not available, try preferred_dashboard
            if (!dashboardType && dataset.preferred_dashboard && dataset.preferred_dashboard.trim() !== '') {
                const preferredValue = dataset.preferred_dashboard.trim();
                
                // Normalize preferred_dashboard display name to dashboard ID
                const dashboardNameToId = {
                    '3D Plotly Explorer': '3DPlotly',
                    '3D Plotly Dashboard': '3DPlotly',
                    '3d plotly explorer': '3DPlotly',
                    '3d plotly dashboard': '3DPlotly',
                    '3D Plotly': '3DPlotly',
                    '3d plotly': '3DPlotly',
                    'plotly': '3DPlotly',
                    '3D VTK Dashboard': '3DVTK',
                    '3d vtk dashboard': '3DVTK',
                    '3D VTK': '3DVTK',
                    '3d vtk': '3DVTK',
                    '4D Dashboard (New)': '4d_dashboardLite',
                    '4D Dashboard': '4d_dashboardLite',
                    '4d dashboard (new)': '4d_dashboardLite',
                    '4d dashboard': '4d_dashboardLite',
                    '4D Dashboard': '4d_dashboardLite',
                    '4d_dashboardLite': '4d_dashboardLite',
                    '4D_dashboardLite': '4d_dashboardLite',
                    'OpenVisus Slice Dashboard': 'OpenVisusSlice',
                    'openvisus slice dashboard': 'OpenVisusSlice',
                    'OpenVisus Slice': 'OpenVisusSlice',
                    'openvisus slice': 'OpenVisusSlice',
                    'openvisus': 'OpenVisusSlice',
                    'Volume Explorer': 'VolumeExplorer',
                    'volume explorer': 'VolumeExplorer',
                    'VolumeExplorer': 'VolumeExplorer',
                    'OpenVisusSlice': 'OpenVisusSlice',
                };
                
                dashboardType = dashboardNameToId[preferredValue] || dashboardNameToId[preferredValue.toLowerCase()];
                
                // If still not found, try to match with viewerManager viewers
                if (!dashboardType && window.viewerManager && window.viewerManager.viewers) {
                    const matchingViewer = Object.values(window.viewerManager.viewers).find(v => {
                        const vName = (v.name || '').toLowerCase();
                        const vId = (v.id || '').toLowerCase();
                        return vName === preferredValue.toLowerCase() || vId === preferredValue.toLowerCase();
                    });
                    
                    if (matchingViewer) {
                        dashboardType = matchingViewer.id;
                    }
                }
            }
            
            // If still no dashboard, use smart selection
            if (!dashboardType) {
                try {
                    dashboardType = await this.selectDashboardForDataset(datasetId, datasetUuid, null);
                } catch (error) {
                    console.warn('Smart selection failed, using default:', error);
                    dashboardType = this.isOrnlChessStrainDataset(dataset) ? 'ORNL_CHESS_strain' : 'OpenVisusSlice';
                }
            }
            
            // Final fallback
            if (!dashboardType) {
                dashboardType = this.isOrnlChessStrainDataset(dataset) ? 'ORNL_CHESS_strain' : 'OpenVisusSlice';
            }

            if (this.isOrnlChessStrainDataset(dataset)) {
                dashboardType = 'ORNL_CHESS_strain';
            }

            const dashboardUrl = await this.fetchDashboardShareUrl(datasetId, dashboardType);
            
            // Open in new tab
            window.open(dashboardUrl, '_blank');
            
            console.log('Dashboard link opened in new tab:', dashboardUrl);
        } catch (error) {
            console.error('Error opening dashboard link:', error);
            alert(error.message || 'Failed to open dashboard link. Please try again.');
        }
    }
    
    /**
     * Generate dashboard URL (similar to viewer-manager's generateViewerUrl)
     */
    async generateDashboardUrl(datasetUuid, datasetServer, datasetName, dashboardType, datasetForStrain = null) {
        // Get dashboard configuration from viewer-manager or API
        let viewer = null;
        
        if (window.viewerManager && window.viewerManager.viewers) {
            // Try to find viewer by dashboard type
            viewer = window.viewerManager.viewers[dashboardType];
            
            // If not found, try case-insensitive match
            if (!viewer) {
                const normalizedType = dashboardType.toLowerCase();
                viewer = Object.values(window.viewerManager.viewers).find(v => {
                    const vId = (v.id || '').toLowerCase();
                    const vType = (v.type || '').toLowerCase();
                    return vId === normalizedType || vType === normalizedType;
                });
            }
        }
        
        // If viewer not found, try to load from API
        if (!viewer) {
            try {
                const dashResponse = await fetch(`${getApiBasePath()}/dashboards.php`);
                if (dashResponse.ok) {
                    const dashData = await dashResponse.json();
                    if (dashData.success && dashData.dashboards) {
                        const dashboard = dashData.dashboards.find(d => 
                            d.enabled && (
                                d.id === dashboardType || 
                                d.id.toLowerCase() === dashboardType.toLowerCase() ||
                                d.type === dashboardType ||
                                d.type?.toLowerCase() === dashboardType.toLowerCase() ||
                                d.name === dashboardType ||
                                d.name?.toLowerCase() === dashboardType.toLowerCase() ||
                                d.display_name === dashboardType ||
                                d.display_name?.toLowerCase() === dashboardType.toLowerCase()
                            )
                        );
                        
                        if (dashboard) {
                            let urlTemplate = dashboard.url_template;
                            if (!urlTemplate && dashboard.nginx_path) {
                                urlTemplate = dashboard.nginx_path + '?uuid={uuid}&server={server}&name={name}';
                            }
                            
                            viewer = {
                                id: dashboard.id,
                                url_template: urlTemplate,
                                nginx_path: dashboard.nginx_path,
                                port: dashboard.port
                            };
                        }
                    }
                }
            } catch (error) {
                console.warn('Could not load dashboard from API:', error);
            }
        }
        
        // If still no viewer, try to find by display name or construct default URL
        let urlTemplate;
        if (viewer && viewer.url_template) {
            urlTemplate = viewer.url_template;
        } else {
            // Try to find viewer by display name match
            if (window.viewerManager && window.viewerManager.viewers) {
                const matchingViewer = Object.values(window.viewerManager.viewers).find(v => {
                    const vName = (v.name || '').toLowerCase();
                    const vDisplayName = (v.display_name || '').toLowerCase();
                    const dashboardTypeLower = dashboardType.toLowerCase();
                    return vName === dashboardTypeLower || 
                           vDisplayName === dashboardTypeLower ||
                           vName.includes(dashboardTypeLower) ||
                           dashboardTypeLower.includes(vName);
                });
                
                if (matchingViewer && matchingViewer.url_template) {
                    viewer = matchingViewer;
                    urlTemplate = matchingViewer.url_template;
                    console.log('Found viewer by display name match:', dashboardType, '->', matchingViewer.id);
                }
            }
            
            // If still no viewer, construct URL from dashboard ID (not display name)
            if (!urlTemplate) {
                // Use the viewer ID if we found one, otherwise try to extract ID from dashboardType
                let pathId;
                if (viewer && viewer.nginx_path) {
                    // Extract from nginx_path (e.g., "/dashboard/plotly" -> "plotly")
                    const match = viewer.nginx_path.match(/\/dashboard\/([^/?]+)/);
                    if (match) {
                        pathId = match[1]; // Use the path as-is (e.g., "plotly", "3DVTK")
                    } else {
                        // If nginx_path doesn't match pattern, use viewer ID
                        pathId = viewer.id ? viewer.id.toLowerCase().replace(/[_-]/g, '') : 'plotly';
                    }
                } else if (viewer && viewer.id) {
                    // If no nginx_path, try to construct from ID
                    // Map dashboard IDs to their nginx paths
                    const idToPath = {
                        '3dplotly': 'plotly',
                        '3dvtk': '3DVTK',
                        '4ddashboardlite': '4d_dashboardLite',
                        'openvisusslice': 'OpenVisusSlice',
                        'volumeexplorer': 'VolumeExplorer',
                        'magicscan': 'magicscan'
                    };
                    const normalizedId = viewer.id.toLowerCase().replace(/[_-]/g, '');
                    pathId = idToPath[normalizedId] || normalizedId;
                } else {
                    // Last resort: try to map display name to nginx path
                    const displayNameToPath = {
                        '3d plotly explorer': 'plotly',
                        '3d plotly dashboard': 'plotly',
                        '3d plotly': 'plotly',
                        'plotly': 'plotly',
                        '3d vtk dashboard': '3DVTK',
                        '3d vtk': '3DVTK',
                        '4d dashboard (new)': '4d_dashboardLite',
                        '4d dashboard': '4d_dashboard',
                        'openvisus slice dashboard': 'OpenVisusSlice',
                        'openvisus slice': 'OpenVisusSlice',
                        'openvisus': 'OpenVisusSlice',
                        'Volume Explorer': 'VolumeExplorer',
                        'volume explorer': 'VolumeExplorer',
                        'VolumeExplorer': 'VolumeExplorer',
                        'magicscan dashboard': 'magicscan',
                        'magicscan': 'magicscan'
                    };
                    const normalizedName = dashboardType.toLowerCase().trim();
                    pathId = displayNameToPath[normalizedName];
                    
                    // If still not found, try to extract from "3D Plotly Explorer" -> "plotly"
                    if (!pathId) {
                        if (normalizedName.includes('plotly')) {
                            pathId = 'plotly';
                        } else if (normalizedName.includes('vtk')) {
                            pathId = '3DVTK';
                        } else if (normalizedName.includes('4d') || normalizedName.includes('4 d')) {
                            pathId = '4d_dashboardLite';
                        } else if (normalizedName.includes('volume explorer') || normalizedName.includes('volumeexplorer')) {
                            pathId = 'VolumeExplorer';
                        } else if (normalizedName.includes('openvisus') || normalizedName.includes('slice')) {
                            pathId = 'OpenVisusSlice';
                        } else if (normalizedName.includes('magicscan') || normalizedName.includes('magic')) {
                            pathId = 'magicscan';
                        } else {
                            // Last resort: remove spaces and special chars
                            pathId = dashboardType.toLowerCase().replace(/[^a-z0-9]/g, '');
                        }
                    }
                }
                urlTemplate = `/dashboard/${pathId}?uuid={uuid}&server={server}&name={name}`;
                console.warn('Constructed URL from dashboard type (fallback):', urlTemplate);
            }
        }
        
        // Replace placeholders
        let url = urlTemplate
            .replace(/{uuid}/g, encodeURIComponent(datasetUuid))
            .replace(/{server}/g, encodeURIComponent(datasetServer || 'false'))
            .replace(/{name}/g, encodeURIComponent(datasetName || ''));

        const dashLower = String(dashboardType || '').toLowerCase();
        if (dashLower === 'ornl_chess_strain' && datasetForStrain) {
            const link = this.pickStrainJsonRemoteLink(datasetForStrain);
            if (link) {
                const low = String(link).trim().toLowerCase();
                const q = low.startsWith('http://') || low.startsWith('https://')
                    ? 'strain_json_url=' + encodeURIComponent(link)
                    : 'strain_json_path=' + encodeURIComponent(link);
                url += (url.includes('?') ? '&' : '?') + q;
            }
        }
        
        // For local development, convert /dashboard/ paths to direct port access
        const isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
        if (isLocal && url.startsWith('/dashboard/') && viewer && viewer.port) {
            const match = url.match(/\/dashboard\/([^/?]+)/);
            const dashboardPathName = match?.[1];
            
            if (dashboardPathName && viewer) {
                const pathAfterDashboard = url.replace(/^\/dashboard\/[^/?]+/, '');
                const appPath = '/' + (viewer.id || dashboardPathName) + (pathAfterDashboard || '/');
                url = `http://localhost:${viewer.port}${appPath}`;
            }
        }
        
        // Make it an absolute URL if it's relative
        if (url.startsWith('/')) {
            const baseUrl = window.location.origin;
            // Dashboards are served from root, not under /portal
            // Only add /portal for portal-specific paths (which dashboards are not)
            // Dashboard paths like /dashboard/... should be at root level
            if (url.startsWith('/dashboard/')) {
                // Dashboard URLs are at root, not under /portal
                url = baseUrl + url;
            } else {
                // For other paths, check if we're in portal context
                const portalPath = isLocal ? '' : '/portal';
                url = baseUrl + portalPath + url;
            }
        }
        
        return url;
    }
    
    /**
     * Show share interface
     */
    async showShareInterface(datasetUuid, datasetName, options = {}) {
        const viewerContainer = document.getElementById('viewerContainer');
        if (!viewerContainer) return;
        const canManageSharing = options.canManageSharing !== false;
        const details = this.currentDatasetDetails || this.currentDataset || {};
        const datasetId = details.id || details.uuid || datasetUuid;
        
        // Show loading state
        viewerContainer.innerHTML = `
            <div class="text-center">
                <div class="spinner-border text-primary" role="status">
                    <span class="visually-hidden">Loading...</span>
                </div>
                <p class="mt-2">Loading share options...</p>
            </div>
        `;
        
        // Load teams
        let teams = [];
        try {
            const teamsResponse = await fetch(`${getApiBasePath()}/get-teams.php`);
            const teamsData = await teamsResponse.json();
            if (teamsData.success && teamsData.teams) {
                teams = teamsData.teams;
            }
        } catch (error) {
            console.warn('Could not load teams:', error);
        }

        const copyLinkSection = `
                        <div class="mb-4">
                            <h6 class="text-primary">
                                <i class="fas fa-link"></i> Dashboard Link
                            </h6>
                            <p class="text-muted small">Copy a link that opens this dataset in a dashboard. Recipients still need permission to view private data.</p>
                            <button type="button" class="btn btn-sm btn-outline-primary" data-action="copy-dashboard-link"
                                    data-dataset-id="${this.escapeHtml(datasetId)}"
                                    data-dataset-uuid="${this.escapeHtml(datasetUuid)}"
                                    data-dataset-name="${this.escapeHtml(datasetName)}"
                                    data-dataset-server="${this.escapeHtml(details.server || '')}">
                                <i class="fas fa-link"></i> Copy Dashboard Link
                            </button>
                        </div>
        `;
        const ownerNotice = canManageSharing ? '' : `
                        <div class="alert alert-info small">
                            <i class="fas fa-info-circle"></i>
                            You can copy a dashboard link. Only the owner can add users or teams.
                        </div>
        `;
        const manageSharingHtml = canManageSharing ? `
                        <hr>
                        <!-- Share with Users Section -->
                        <div class="mb-4">
                            <h6 class="text-primary">
                                <i class="fas fa-user"></i> Share with Users
                            </h6>
                            <p class="text-muted small">Enter email addresses to share this dataset with individual users.</p>
                            
                            <div id="user-email-entries">
                                <div class="email-entry mb-2">
                                    <div class="input-group">
                                        <input type="email" class="form-control form-control-sm user-email-input" 
                                               placeholder="user@example.com" 
                                               data-entry-index="1">
                                        <button type="button" class="btn btn-sm btn-outline-danger remove-email-btn" 
                                                onclick="datasetManager.removeEmailEntry(1)" 
                                                style="display: none;">
                                            <i class="fas fa-times"></i>
                                        </button>
                                    </div>
                                </div>
                            </div>
                            
                            <button type="button" class="btn btn-sm btn-outline-secondary mt-2" 
                                    onclick="datasetManager.addEmailEntry()">
                                <i class="fas fa-plus"></i> Add Another Email
                            </button>
                            
                            <button type="button" class="btn btn-sm btn-primary mt-2 ms-2" 
                                    onclick="datasetManager.shareWithUsers()">
                                <i class="fas fa-share"></i> Share with Users
                            </button>
                        </div>
                        
                        <hr>
                        
                        <!-- Share with Teams Section -->
                        <div class="mb-4">
                            <h6 class="text-primary">
                                <i class="fas fa-users"></i> Share with Teams
                            </h6>
                            <p class="text-muted small">Select a team to share this dataset with all team members.</p>
                            
                            ${teams.length > 0 ? `
                                <div class="mb-3">
                                    <label class="form-label">Select Team:</label>
                                    <select class="form-select" id="share-team-select">
                                        <option value="">-- Select a Team --</option>
                                        ${teams.map(team => `
                                            <option value="${this.escapeHtml(team.team_name)}" 
                                                    data-team-uuid="${this.escapeHtml(team.uuid || '')}">
                                                ${this.escapeHtml(team.team_name)} ${team.is_owner ? '(Owner)' : ''}
                                            </option>
                                        `).join('')}
                                    </select>
                                </div>
                                
                                <button type="button" class="btn btn-sm btn-primary" 
                                        onclick="datasetManager.shareWithTeam()">
                                    <i class="fas fa-share"></i> Share with Team
                                </button>
                            ` : `
                                <div class="alert alert-info">
                                    <i class="fas fa-info-circle"></i> You are not a member of any teams. 
                                    Create a team first to share datasets with teams.
                                </div>
                            `}
                        </div>
        ` : '';

        const html = `
            <div class="share-interface container mt-4">
                <div class="card">
                    <div class="card-header bg-primary text-white">
                        <h5 class="mb-0">
                            <i class="fas fa-share-alt"></i> Share Dataset: ${this.escapeHtml(datasetName)}
                        </h5>
                    </div>
                    <div class="card-body">
                        <input type="hidden" id="share-dataset-uuid" value="${this.escapeHtml(datasetUuid)}">
                        ${ownerNotice}
                        ${copyLinkSection}
                        ${manageSharingHtml}
                        <div class="d-flex justify-content-between">
                            <button type="button" class="btn btn-secondary" 
                                    onclick="datasetManager.closeShareInterface()">
                                <i class="fas fa-times"></i> Close
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        `;
        
        viewerContainer.innerHTML = html;
    }
    
    /**
     * Add email entry
     */
    addEmailEntry() {
        const container = document.getElementById('user-email-entries');
        if (!container) return;
        
        const entries = container.querySelectorAll('.email-entry');
        const nextIndex = entries.length + 1;
        
        const newEntry = document.createElement('div');
        newEntry.className = 'email-entry mb-2';
        newEntry.innerHTML = `
            <div class="input-group">
                <input type="email" class="form-control form-control-sm user-email-input" 
                       placeholder="user@example.com" 
                       data-entry-index="${nextIndex}">
                <button type="button" class="btn btn-sm btn-outline-danger remove-email-btn" 
                        onclick="datasetManager.removeEmailEntry(${nextIndex})">
                    <i class="fas fa-times"></i>
                </button>
            </div>
        `;
        
        container.appendChild(newEntry);
        this.updateEmailEntryButtons();
    }
    
    /**
     * Remove email entry
     */
    removeEmailEntry(index) {
        const entry = document.querySelector(`.email-entry input[data-entry-index="${index}"]`)?.closest('.email-entry');
        if (entry) {
            entry.remove();
            this.updateEmailEntryButtons();
        }
    }
    
    /**
     * Update email entry buttons visibility
     */
    updateEmailEntryButtons() {
        const entries = document.querySelectorAll('.email-entry');
        entries.forEach((entry, idx) => {
            const removeBtn = entry.querySelector('.remove-email-btn');
            if (removeBtn) {
                removeBtn.style.display = entries.length > 1 ? 'block' : 'none';
            }
        });
    }
    
    /**
     * Share with users
     */
    async shareWithUsers() {
        const details = this.currentDatasetDetails || this.currentDataset;
        if (details && !this.isDatasetOwner(details)) {
            alert('Only the dataset owner can add users.');
            return;
        }
        const datasetUuid = document.getElementById('share-dataset-uuid')?.value;
        if (!datasetUuid) {
            alert('Dataset UUID not found');
            return;
        }
        
        // Get all email inputs
        const emailInputs = document.querySelectorAll('.user-email-input');
        const emails = Array.from(emailInputs)
            .map(input => input.value.trim())
            .filter(email => email && this.isValidEmail(email));
        
        if (emails.length === 0) {
            alert('Please enter at least one valid email address');
            return;
        }
        
        // Share with each user
        const results = [];
        for (const email of emails) {
            try {
                const response = await fetch(`${getApiBasePath()}/share-dataset.php`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        dataset_uuid: datasetUuid,
                        user_email: email
                    })
                });
                
                const data = await response.json();
                results.push({ email, success: data.success, error: data.error });
            } catch (error) {
                results.push({ email, success: false, error: error.message });
            }
        }
        
        // Show results
        const successCount = results.filter(r => r.success).length;
        const failCount = results.filter(r => !r.success).length;
        
        let message = `Sharing completed:\n`;
        message += `✓ Successfully shared with ${successCount} user(s)\n`;
        if (failCount > 0) {
            message += `✗ Failed to share with ${failCount} user(s)\n\n`;
            message += 'Errors:\n';
            results.filter(r => !r.success).forEach(r => {
                message += `  • ${r.email}: ${r.error || 'Unknown error'}\n`;
            });
        }
        
        alert(message);
        
        // Close interface if all successful
        if (failCount === 0) {
            this.closeShareInterface();
        }
    }
    
    /**
     * Share with team
     */
    async shareWithTeam() {
        const details = this.currentDatasetDetails || this.currentDataset;
        if (details && !this.isDatasetOwner(details)) {
            alert('Only the dataset owner can share with a team.');
            return;
        }
        const datasetUuid = document.getElementById('share-dataset-uuid')?.value;
        const teamSelect = document.getElementById('share-team-select');
        
        if (!datasetUuid) {
            alert('Dataset UUID not found');
            return;
        }
        
        if (!teamSelect || !teamSelect.value) {
            alert('Please select a team');
            return;
        }
        
        const teamName = teamSelect.value;
        const selectedOption = teamSelect.options[teamSelect.selectedIndex];
        const teamUuid = selectedOption ? selectedOption.getAttribute('data-team-uuid') : null;
        
        try {
            const response = await fetch(`${getApiBasePath()}/share-dataset.php`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    dataset_uuid: datasetUuid,
                    team_name: teamName,
                    team_uuid: teamUuid
                })
            });
            
            const data = await response.json();
            
            if (data.success) {
                alert(data.message || `Dataset shared successfully with team: ${teamName}`);
                this.closeShareInterface();
            } else {
                alert(`Error sharing dataset: ${data.error || 'Unknown error'}`);
            }
        } catch (error) {
            console.error('Error sharing dataset with team:', error);
            alert('Error sharing dataset with team: ' + error.message);
        }
    }
    
    /**
     * Close share interface
     */
    closeShareInterface() {
        const viewerContainer = document.getElementById('viewerContainer');
        if (viewerContainer && this.currentDataset) {
            // Reload the dashboard/viewer
            this.loadDashboard(
                this.currentDataset.id,
                this.currentDataset.name,
                this.currentDataset.uuid,
                this.currentDataset.server
            );
        }
    }
    
    /**
     * Validate email
     */
    isValidEmail(email) {
        const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        return re.test(email);
    }

    /**
     * Retry conversion for a failed dataset
     */
    async retryConversion(datasetUuid, datasetName, buttonElement) {
        if (!datasetUuid) {
            alert('Dataset UUID not found');
            return;
        }

        // Confirm retry (message will be updated based on dataset type)
        if (!confirm(`Retry processing for "${datasetName}"?\n\nThis will reset the status and the background service will process it again.`)) {
            return;
        }

        // Disable button and show loading state
        const originalHTML = buttonElement.innerHTML;
        buttonElement.disabled = true;
        buttonElement.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Retrying...';

        try {
            const response = await fetch(`${getApiBasePath()}/retry-conversion.php`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ dataset_uuid: datasetUuid })
            });

            // Check if response is OK before trying to parse JSON
            if (!response.ok) {
                const text = await response.text();
                console.error('Retry failed with status:', response.status, 'Response:', text);
                throw new Error(`Server error: ${response.status}`);
            }

            // Try to parse JSON, but handle HTML error responses
            const text = await response.text();
            let data;
            try {
                data = JSON.parse(text);
            } catch (parseError) {
                console.error('Failed to parse JSON response:', text);
                throw new Error('Server returned invalid response. Check console for details.');
            }

            if (data.success) {
                // Show success message (different for Google Drive vs regular conversion)
                const message = data.message || (data.status === 'submitted' 
                    ? `Google Drive upload retry triggered successfully!\n\nDataset "${datasetName}" status set to "submitted". The background service will process the Google Drive upload shortly.`
                    : `Conversion retry triggered successfully!\n\nDataset "${datasetName}" has been queued for conversion. The background service will process it shortly.`);
                alert(message);
                
                // Reload datasets to show updated status
                this.loadDatasets();
            } else {
                alert('Error retrying conversion: ' + (data.error || data.message || 'Unknown error'));
                // Restore button
                buttonElement.disabled = false;
                buttonElement.innerHTML = originalHTML;
            }
        } catch (error) {
            console.error('Error retrying conversion:', error);
            alert('Error retrying conversion: ' + error.message);
            // Restore button
            buttonElement.disabled = false;
            buttonElement.innerHTML = originalHTML;
        }
    }

    async openS3Move(datasetId) {
        const panel = document.getElementById('datasetDetails') || document.querySelector('.dataset-details');
        const host = document.createElement('div');
        host.className = 'border rounded p-3 my-3';
        host.innerHTML = '<div class="text-muted">Loading S3 rate…</div>';
        if (panel) {
            panel.prepend(host);
        }
        const fail = (message) => {
            host.innerHTML = `<div class="alert alert-danger mb-0">${this.escapeHtml(message)}</div>`;
        };
        try {
            const quoteResponse = await fetch(`${getApiBasePath()}/dataset-s3.php?dataset=${encodeURIComponent(datasetId)}`, { credentials: 'same-origin' });
            const quote = await quoteResponse.json();
            if (!quoteResponse.ok || quote.success === false) {
                fail(quote.error || 'Could not load the storage rate');
                return;
            }
            const billing = quote.dataset?.billing || quote.billing || {};
            const settingsResponse = await fetch(`${getApiBasePath()}/user-s3-settings.php`, { credentials: 'same-origin' });
            const settingsPayload = await settingsResponse.json();
            const s3 = settingsPayload.s3 || {};
            const price = billing.usd_per_tb_month ?? 10;
            const estimate = billing.estimated_monthly_usd ?? 0;
            host.innerHTML = `
                <h6>Move to S3</h6>
                <p class="mb-2">Rate <strong>$${Number(price).toFixed(2)} / TB / month</strong>.
                    This dataset is about ${this.escapeHtml(String(billing.local_bytes ?? ''))} bytes locally,
                    estimated <strong>$${Number(estimate).toFixed(2)} / month</strong>.</p>
                <p class="mb-2">Destination ${this.escapeHtml(s3.endpoint || billing.endpoint || '(not set)')}
                    bucket ${this.escapeHtml(s3.bucket || billing.bucket || '(not set)')}.
                    ${s3.has_secret ? 'A secret is saved.' : 'No secret is saved yet.'}</p>
                <form class="row g-2">
                    <div class="col-md-6"><input class="form-control" name="endpoint" placeholder="Endpoint" value="${this.escapeHtml(s3.endpoint || '')}"></div>
                    <div class="col-md-3"><input class="form-control" name="region" placeholder="Region" value="${this.escapeHtml(s3.region || '')}"></div>
                    <div class="col-md-3"><input class="form-control" name="bucket" placeholder="Bucket" value="${this.escapeHtml(s3.bucket || '')}"></div>
                    <div class="col-md-4"><input class="form-control" name="prefix" placeholder="Prefix" value="${this.escapeHtml(s3.prefix || '')}"></div>
                    <div class="col-md-4"><input class="form-control" name="access_key_id" placeholder="Access key id" autocomplete="off" value="${this.escapeHtml(s3.access_key_id || '')}"></div>
                    <div class="col-md-4"><input class="form-control" name="secret_access_key" type="password" placeholder="Secret (leave blank to keep)" autocomplete="new-password"></div>
                    <div class="col-12">
                        <button type="button" class="btn btn-outline-primary btn-sm" data-s3="save">Save settings</button>
                        <button type="button" class="btn btn-primary btn-sm" data-s3="accept">Accept rate and move</button>
                        <button type="button" class="btn btn-outline-danger btn-sm" data-s3="abort">Discard partial S3 copy</button>
                    </div>
                    <div class="col-12"><span data-s3="status"></span></div>
                </form>`;
            const status = host.querySelector('[data-s3="status"]');
            const fields = () => {
                const data = new FormData(host.querySelector('form'));
                return {
                    endpoint: data.get('endpoint'),
                    region: data.get('region'),
                    bucket: data.get('bucket'),
                    prefix: data.get('prefix'),
                    access_key_id: data.get('access_key_id'),
                    secret_access_key: data.get('secret_access_key'),
                };
            };
            host.querySelector('[data-s3="save"]').addEventListener('click', async () => {
                status.textContent = 'Saving…';
                const response = await fetch(`${getApiBasePath()}/user-s3-settings.php`, {
                    method: 'PUT',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(fields()),
                });
                const saved = await response.json();
                status.textContent = response.ok ? 'Settings saved. The secret is not shown again.' : (saved.error || 'Save failed');
            });
            host.querySelector('[data-s3="accept"]').addEventListener('click', async () => {
                status.textContent = 'Saving settings…';
                const save = await fetch(`${getApiBasePath()}/user-s3-settings.php`, {
                    method: 'PUT',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(fields()),
                });
                if (!save.ok) {
                    const saved = await save.json();
                    status.textContent = saved.error || 'Save failed';
                    return;
                }
                const consent = await fetch(`${getApiBasePath()}/dataset-s3.php?dataset=${encodeURIComponent(datasetId)}`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action: 'consent' }),
                });
                const consentBody = await consent.json();
                if (!consent.ok) {
                    status.textContent = consentBody.error || 'Could not record acceptance';
                    return;
                }
                const move = await fetch(`${getApiBasePath()}/dataset-s3.php?dataset=${encodeURIComponent(datasetId)}`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action: 'move' }),
                });
                const moveBody = await move.json();
                status.textContent = move.ok
                    ? 'Move queued. Local files stay until every file is verified on S3.'
                    : (moveBody.error || 'Move was not queued');
            });
            host.querySelector('[data-s3="abort"]').addEventListener('click', async () => {
                const abort = await fetch(`${getApiBasePath()}/dataset-s3.php?dataset=${encodeURIComponent(datasetId)}`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action: 'abort' }),
                });
                const abortBody = await abort.json();
                status.textContent = abort.ok
                    ? 'Partial S3 objects for this move were deleted. Server files were not touched.'
                    : (abortBody.error || 'Abort failed');
            });
        } catch (error) {
            fail(error.message || 'Could not open the S3 move');
        }
    }

    /**
     * Delete dataset
     */
    async deleteDataset(datasetId) {
        await this.ensureUserContext();
        const details = this.currentDatasetDetails || this.currentDataset;
        if (details && !this.isDatasetOwner(details)) {
            alert('Only the dataset owner can delete it.');
            return;
        }
        if (confirm('Are you sure you want to delete this dataset? This action cannot be undone.')) {
            try {
                const response = await fetch(`${getApiBasePath()}/delete-dataset.php`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ dataset_id: datasetId })
                });

                // Check if response is OK before trying to parse JSON
                if (!response.ok) {
                    const text = await response.text();
                    console.error('Delete failed with status:', response.status, 'Response:', text);
                    throw new Error(`Server error: ${response.status}`);
                }

                // Try to parse JSON, but handle HTML error responses
                const text = await response.text();
                let data;
                try {
                    data = JSON.parse(text);
                } catch (parseError) {
                    console.error('Failed to parse JSON response:', text);
                    throw new Error('Server returned invalid response. Check console for details.');
                }

                if (data.success) {
                    alert('Dataset deleted successfully');
                    location.reload();
                } else {
                    alert('Error deleting dataset: ' + (data.error || 'Unknown error'));
                }
            } catch (error) {
                console.error('Error deleting dataset:', error);
                alert('Error deleting dataset: ' + error.message);
            }
        }
    }

    /**
     * Filter datasets
     */
    filterDatasets(searchTerm) {
        const datasetItems = document.querySelectorAll('.dataset-item');
        
        datasetItems.forEach(item => {
            const datasetName = item.querySelector('.dataset-name').textContent.toLowerCase();
            const matches = datasetName.includes(searchTerm.toLowerCase());
            
            item.style.display = matches ? 'block' : 'none';
        });
    }

    /**
     * Sort datasets
     */
    sortDatasets(sortBy) {
        // Implement sorting logic
        console.log('Sorting datasets by:', sortBy);
    }

    /**
     * Get status color
     */
    getStatusColor(status) {
        if (!status) return 'secondary';
        
        const statusLower = status.toLowerCase();
        
        // Success statuses
        if (statusLower === 'done' || statusLower === 'ready' || statusLower === 'completed') {
            return 'success';
        }
        
        // Warning/processing statuses
        if (statusLower.includes('processing') || 
            statusLower.includes('converting') || 
            statusLower.includes('queued') ||
            statusLower === 'pending' ||
            statusLower === 'uploading') {
            return 'warning';
        }
        
        // Error/failed statuses
        if (statusLower.includes('failed') || 
            statusLower.includes('error') ||
            statusLower === 'error') {
            return 'danger';
        }
        
        // Info statuses
        if (statusLower === 'info' || statusLower === 'pending') {
            return 'info';
        }
        
        return 'secondary';
    }

    /**
     * Get file icon
     */
    getFileIcon(sensor) {
        const icons = {
            'TIFF': 'fas fa-image',
            'TIFF_RGB': 'fas fa-image',
            'NETCDF': 'fas fa-database',
            'HDF5': 'fas fa-database',
            '4D_NEXUS': 'fas fa-cube',
            'ORNL_CHESS_STRAIN': 'fas fa-border-all',
            'RGB DRONE': 'fas fa-drone',
            'MapIR DRONE': 'fas fa-drone'
        };
        
        return icons[sensor] || 'fas fa-file';
    }

    /**
     * Sidebar icon: cloud for S3-linked datasets, otherwise sensor/format icon.
     */
    isS3LinkedDataset(dataset) {
        if (!dataset) {
            return false;
        }
        if (dataset.has_s3_browser === true) {
            return true;
        }

        const link = String(
            dataset.google_drive_link || dataset.download_url || dataset.viewer_url || ''
        ).trim().toLowerCase();
        if (link.startsWith('s3://')) {
            return true;
        }

        const tagsText = Array.isArray(dataset.tags)
            ? dataset.tags.join(' ').toLowerCase()
            : String(dataset.tags || '').toLowerCase();
        if (tagsText.includes('link to s3')) {
            return true;
        }

        const connection = this.resolveDatasetConnection(dataset);
        const isRemote = String(dataset.server || '').toLowerCase() === 'true'
            || connection.datasetServer === 'true'
            || this.isRemoteLinkedDataset(connection.link);
        if (!isRemote) {
            return false;
        }

        if (link) {
            const leaf = link.split('/').pop().split('?')[0];
            if (leaf && !leaf.includes('.idx') && !leaf.endsWith('.json')) {
                return true;
            }
        }

        return Number(dataset.data_size || 0) === 0;
    }

    getDatasetListIcon(dataset) {
        if (this.isS3LinkedDataset(dataset)) {
            return 'fas fa-cloud dataset-s3-icon';
        }
        return this.getFileIcon(dataset?.sensor);
    }

    /**
     * Format file size
     * Input is assumed to be in GB (as a float/numeric value from database)
     * Converts and displays in the most appropriate unit (KB, MB, GB, TB)
     */
    formatFileSize(sizeGb) {
        if (!sizeGb || sizeGb == 0) return '0 B';
        
        // Ensure it's a number
        const size = parseFloat(sizeGb);
        if (isNaN(size) || size <= 0) return '0 B';
        
        // Convert GB to bytes for calculation
        const bytes = size * 1024 * 1024 * 1024;
        
        // Determine the best unit to display
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let pow = Math.floor((bytes ? Math.log(bytes) : 0) / Math.log(1024));
        pow = Math.min(pow, units.length - 1);
        
        // Convert to the appropriate unit
        const value = bytes / Math.pow(1024, pow);
        
        // Format with appropriate decimal places
        let decimals = 2;
        if (pow === 0) decimals = 0; // Bytes - no decimals
        else if (pow === 1) decimals = 1; // KB - 1 decimal
        else if (pow >= 2) decimals = 2; // MB, GB, TB - 2 decimals
        
        return value.toFixed(decimals) + ' ' + units[pow];
    }

    /**
     * Format date
     */
    formatDate(dateString) {
        if (typeof formatPortalDate === 'function') {
            return formatPortalDate(dateString);
        }
        if (!dateString) return 'Unknown';
        const date = new Date(dateString);
        return date.toLocaleDateString() + ' ' + date.toLocaleTimeString();
    }

    /**
     * Show error message
     */
    showError(message) {
        console.error(message);
        // You can implement a toast notification or alert here
        alert(message);
    }
}

// Initialize dataset manager when DOM is loaded
document.addEventListener('DOMContentLoaded', function() {
    window.datasetManager = new DatasetManager();
});
