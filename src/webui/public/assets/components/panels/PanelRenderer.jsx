// Panel Renderer Components - Shared between Main Web-UI and Guild Web-UI

// Panel Renderer - Renders panel content, embeds, and components
// Supports both V1 (embeds) and V2 (containers) formats
function PanelRenderer({ panel, onButton, onDropdown, onModal, onRefresh, onModalCancel, executing, disabled, guildId }) {
  if (!panel) return null;

  // Combine executing state with disabled prop (e.g., when channel not selected)
  const isDisabled = executing || disabled;

  // If panel has a modal, render it as a form instead of regular components
  if (panel.modal) {
    return (
      <ModalRenderer
        modal={panel.modal}
        onSubmit={onModal}
        onCancel={onModalCancel || onRefresh}
        executing={executing}
        guildId={guildId}
      />
    );
  }

  // V2 Response - render containers
  if (panel.isV2 && panel.containers) {
    return (
      <div className="panel-content panel-v2">
        {panel.containers.map((container, idx) => (
          <V2Container
            key={idx}
            container={container}
            onButton={onButton}
            onDropdown={onDropdown}
            disabled={isDisabled}
            resolvedUsers={panel.resolvedUsers}
          />
        ))}
      </div>
    );
  }

  // V1 Response - render embeds and components
  return (
    <div className="panel-content">
      {panel.content && (
        <div style={{ marginBottom: '15px', whiteSpace: 'pre-wrap' }}>
          {panel.content}
        </div>
      )}

      {panel.embeds && panel.embeds.map((embed, idx) => (
        <PanelEmbed key={idx} embed={embed} resolvedUsers={panel.resolvedUsers} />
      ))}

      {panel.components && panel.components.map((row, rowIdx) => (
        <PanelActionRow
          key={rowIdx}
          row={row}
          onButton={onButton}
          onDropdown={onDropdown}
          disabled={isDisabled}
        />
      ))}
    </div>
  );
}

// ============================================================================
// V2 Components
// ============================================================================

// V2 Container - wrapper with accent color
function V2Container({ container, onButton, onDropdown, disabled, resolvedUsers }) {
  const accentColor = container.accentColor
    ? '#' + container.accentColor.toString(16).padStart(6, '0')
    : '#5865F2';

  return (
    <div style={{
      backgroundColor: '#2f3136',
      borderLeft: '4px solid ' + accentColor,
      borderRadius: '4px',
      padding: '16px',
      marginBottom: '16px',
    }}>
      {container.components && container.components.map((comp, idx) => (
        <V2Component
          key={idx}
          component={comp}
          onButton={onButton}
          onDropdown={onDropdown}
          disabled={disabled}
          resolvedUsers={resolvedUsers}
        />
      ))}
    </div>
  );
}

// V2 Component Router
function V2Component({ component, onButton, onDropdown, disabled, resolvedUsers }) {
  // Safety check
  if (!component || !component.type) {
    return null;
  }

  switch (component.type) {
    case 'text_display':
      return <V2TextDisplay content={component.content} resolvedUsers={resolvedUsers} />;

    case 'separator':
      return <V2Separator spacing={component.spacing} divider={component.divider} />;

    case 'section':
      return (
        <V2Section
          section={component}
          onButton={onButton}
          disabled={disabled}
          resolvedUsers={resolvedUsers}
        />
      );

    case 'action_row':
      return (
        <PanelActionRow
          row={component}
          onButton={onButton}
          onDropdown={onDropdown}
          disabled={disabled}
        />
      );

    case 'media_gallery':
      return <V2MediaGallery items={component.items} />;

    case 'file':
      return <V2File url={component.url} filename={component.filename} />;

    default:
      return null;
  }
}

// V2 Text Display
function V2TextDisplay({ content, resolvedUsers }) {
  if (!content) return null;

  return (
    <div style={{
      color: '#dcddde',
      fontSize: '14px',
      lineHeight: '1.375',
      marginBottom: '8px',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
    }}>
      {parseMarkdown(content, resolvedUsers)}
    </div>
  );
}

// V2 Separator
function V2Separator({ spacing, divider }) {
  const pad = spacing === 2 ? '16px' : '8px';

  if (divider === false) {
    return <div style={{ height: pad }} />;
  }

  return (
    <div style={{ padding: pad + ' 0' }}>
      <hr style={{
        border: 'none',
        borderTop: '1px solid #40444b',
        margin: 0,
      }} />
    </div>
  );
}

// V2 Section - text with optional accessory (button or thumbnail)
function V2Section({ section, onButton, disabled, resolvedUsers }) {
  const hasAccessory = section.accessory != null;

  return (
    <div style={{
      display: 'flex',
      alignItems: 'flex-start',
      gap: '16px',
      marginBottom: '8px',
    }}>
      <div style={{ flex: 1 }}>
        {section.textDisplays && section.textDisplays.map((td, idx) => (
          <V2TextDisplay key={idx} content={td.content} resolvedUsers={resolvedUsers} />
        ))}
      </div>

      {hasAccessory && section.accessory.type === 'button' && (
        <V2SectionButton button={section.accessory} onButton={onButton} disabled={disabled} />
      )}

      {hasAccessory && section.accessory.type === 'thumbnail' && (
        <img
          src={section.accessory.url}
          alt={section.accessory.description || ''}
          style={{
            width: '80px',
            height: '80px',
            borderRadius: '4px',
            objectFit: 'cover',
            flexShrink: 0,
          }}
        />
      )}
    </div>
  );
}

// V2 Section Button
function V2SectionButton({ button, onButton, disabled }) {
  const styleMap = {
    1: { bg: '#5865F2', hover: '#4752c4' },
    2: { bg: '#4f545c', hover: '#686d73' },
    3: { bg: '#3ba55c', hover: '#2d7d46' },
    4: { bg: '#ed4245', hover: '#c03537' },
  };
  const colors = styleMap[button.style] || styleMap[2];

  function handleClick() {
    if (disabled || button.disabled || !button.customId) return;

    let buttonId = button.customId;
    const parts = button.customId.split('_');
    const btnIndex = parts.indexOf('btn');
    if (btnIndex !== -1 && btnIndex < parts.length - 1) {
      buttonId = parts.slice(btnIndex + 1).join('_');
    }
    onButton(buttonId);
  }

  return (
    <button
      onClick={handleClick}
      disabled={disabled || button.disabled}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        padding: '8px 16px',
        backgroundColor: colors.bg,
        color: '#fff',
        border: 'none',
        borderRadius: '4px',
        fontSize: '14px',
        fontWeight: 500,
        cursor: disabled || button.disabled ? 'not-allowed' : 'pointer',
        opacity: disabled || button.disabled ? 0.5 : 1,
        flexShrink: 0,
      }}
    >
      {button.emoji && (
        button.emoji.id
          ? <img
              src={'https://cdn.discordapp.com/emojis/' + button.emoji.id + (button.emoji.animated ? '.gif' : '.png')}
              alt=""
              style={{ width: '18px', height: '18px' }}
            />
          : <span>{button.emoji.name}</span>
      )}
      {button.label}
    </button>
  );
}

// V2 Media Gallery
function V2MediaGallery({ items }) {
  if (!items || items.length === 0) return null;

  const cols = items.length === 1 ? '1fr' : 'repeat(auto-fill, minmax(150px, 1fr))';

  return (
    <div style={{
      display: 'grid',
      gridTemplateColumns: cols,
      gap: '8px',
      marginBottom: '8px',
    }}>
      {items.map((item, idx) => (
        <img
          key={idx}
          src={item.url}
          alt={item.description || ''}
          style={{
            width: '100%',
            borderRadius: '4px',
            objectFit: 'cover',
          }}
        />
      ))}
    </div>
  );
}

// V2 File
function V2File({ url, filename }) {
  if (!url) return null;

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '8px',
        padding: '8px 12px',
        backgroundColor: '#40444b',
        borderRadius: '4px',
        color: '#00b0f4',
        textDecoration: 'none',
        marginBottom: '8px',
      }}
    >
      📎 {filename || 'Download'}
    </a>
  );
}

// The modal parts the web form shows, with the Discord component type each submits as; a text display submits nothing.
const MODAL_PART_TYPES = {
  text_input: 4, select: 3, user_select: 5, role_select: 6, channel_select: 8, file_upload: 19,
  radio_group: 21, checkbox_group: 22, checkbox: 23, text_display: null,
};

// A submit travels as JSON, in a request row of at most 16 KiB when another machine holds the server
// (panelRequestShape.ts MAX_BODY_BYTES); 1 KiB of it is kept for the panel, modal, server and user ids.
const WEB_SUBMIT_MAX_BYTES = 15 * 1024;
// Base64 makes a file a third larger: 10 KiB of files is 13,656 bytes of the submit, leaving room for the other parts.
const WEB_UPLOAD_MAX_BYTES = 10 * 1024;
const WEB_UPLOAD_TOO_LARGE = 'The web panel sends at most 10 KB of files with one pop-up. Send a larger file from the pop-up in Discord.';

function pickedCount(value) {
  if (Array.isArray(value)) return value.length;
  return value === undefined || value === null || value === '' ? 0 : 1;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Modal Renderer - Renders Discord-style modal as a form
function ModalRenderer({ modal, onSubmit, onCancel, executing, guildId }) {
  const { useState, useEffect, useRef } = React;
  const [formValues, setFormValues] = useState({});
  const [fileData, setFileData] = useState({}); // Store file contents for upload fields
  const [validationError, setValidationError] = useState(null);
  const [availableRoles, setAvailableRoles] = useState([]);
  const [loadingRoles, setLoadingRoles] = useState(false);
  const [availableChannels, setAvailableChannels] = useState([]);
  const fileInputRefs = useRef({});

  const hasChannelSelect = modal.components?.some(row =>
    row.components?.some(c => c.type === 'channel_select')
  );

  useEffect(() => {
    if (hasChannelSelect && guildId) {
      const fetchChannels = typeof api !== 'undefined'
        ? api.get(`/panels/channels?guildId=${guildId}`)
        : guildApi.getChannels(guildId);

      fetchChannels
        .then(res => {
          if (res.success) {
            setAvailableChannels(res.channels || []);
          }
        })
        .catch(err => console.error('Failed to fetch channels:', err));
    }
  }, [modal.customId, guildId, hasChannelSelect]);

  const discordOnly = modal.components?.some(row =>
    row.components?.some(c => !Object.prototype.hasOwnProperty.call(MODAL_PART_TYPES, c.type))
  );

  // Check if modal has role_select components
  const hasRoleSelect = modal.components?.some(row =>
    row.components?.some(c => c.type === 'role_select')
  );

  // Fetch roles when modal has role_select and guildId is available
  useEffect(() => {
    if (hasRoleSelect && guildId) {
      setLoadingRoles(true);
      // Use appropriate API based on context (main UI uses 'api', guild UI uses 'guildApi')
      const fetchRoles = typeof api !== 'undefined'
        ? api.get(`/panels/roles?guildId=${guildId}`)
        : guildApi.getRoles(guildId);

      fetchRoles
        .then(res => {
          if (res.success) {
            setAvailableRoles(res.roles || []);
          }
        })
        .catch(err => console.error('Failed to fetch roles:', err))
        .finally(() => setLoadingRoles(false));
    }
  }, [modal.customId, guildId, hasRoleSelect]);

  // Initialize form values from component defaults
  useEffect(() => {
    const initialValues = {};
    if (modal.components) {
      modal.components.forEach(row => {
        row.components?.forEach(component => {
          if (component.type === 'text_input') {
            initialValues[component.customId] = component.value || '';
          }
          if (component.type === 'role_select') {
            const defaults = component.defaultValues || [];
            initialValues[component.customId] = component.maxValues > 1 ? defaults : (defaults[0] || '');
          }
          if (component.type === 'user_select' || component.type === 'channel_select') {
            initialValues[component.customId] = component.defaultValues || [];
          }
          if (component.type === 'select') {
            const defaults = (component.options || []).filter(o => o.default).map(o => o.value);
            initialValues[component.customId] = component.maxValues > 1 ? defaults : (defaults[0] || '');
          }
          if (component.type === 'checkbox') {
            initialValues[component.customId] = component.default === true;
          }
          if (component.type === 'checkbox_group') {
            initialValues[component.customId] = (component.options || []).filter(o => o.default).map(o => o.value);
          }
          if (component.type === 'radio_group') {
            initialValues[component.customId] = (component.options || []).find(o => o.default)?.value ?? null;
          }
        });
      });
    }
    setFormValues(initialValues);
    setFileData({}); // Reset file data when modal changes
  }, [modal.customId]);

  function handleInputChange(customId, value) {
    setFormValues(prev => ({
      ...prev,
      [customId]: value
    }));
    setValidationError(null);
  }

  // Handle file selection
  function handleFileChange(customId, event) {
    const files = Array.from(event.target.files || []);
    const tooLarge = files.reduce((sum, file) => sum + file.size, 0) > WEB_UPLOAD_MAX_BYTES;
    if (files.length === 0 || tooLarge) {
      setFileData(prev => {
        const updated = { ...prev };
        delete updated[customId];
        return updated;
      });
      if (tooLarge) setValidationError(WEB_UPLOAD_TOO_LARGE);
      return;
    }

    Promise.all(files.map(file => file.arrayBuffer().then(buffer => {
      const bytes = new Uint8Array(buffer);
      return { name: file.name, size: file.size, type: file.type, base64: bytesToBase64(bytes), bytes };
    })))
      .then(read => {
        setFileData(prev => ({ ...prev, [customId]: read }));
        setValidationError(null);
      })
      .catch(() => setValidationError(`Failed to read file: ${files.map(file => file.name).join(', ')}`));
  }

  function handleSubmit(e) {
    e.preventDefault();
    setValidationError(null);

    if (discordOnly) {
      setValidationError('This pop-up has a part the web panel cannot show. Open it in Discord to submit it.');
      return;
    }

    // Check for required file uploads
    if (modal.components) {
      for (const row of modal.components) {
        for (const component of (row.components || [])) {
          if (component.type === 'file_upload') {
            const count = (fileData[component.customId] || []).length;
            const min = component.minValues ?? 1;
            const max = component.maxValues ?? 1;
            if (component.required && count === 0) {
              setValidationError(`Please select a file for: ${component.label}`);
              return;
            }
            if (count > 0 && count < min) {
              setValidationError(`Select at least ${min} files for: ${component.label}`);
              return;
            }
            if (count > max) {
              setValidationError(`Select at most ${max} ${max === 1 ? 'file' : 'files'} for: ${component.label}`);
              return;
            }
          }
          if (component.type === 'text_input') {
            const text = formValues[component.customId] || '';
            if (component.required && text === '') {
              setValidationError(`Please fill in: ${component.label}`);
              return;
            }
            if (text !== '' && component.minLength && text.length < component.minLength) {
              setValidationError(`Write at least ${component.minLength} characters for: ${component.label}`);
              return;
            }
          }
          if (component.type === 'select') {
            const count = pickedCount(formValues[component.customId]);
            const min = component.minValues ?? 1;
            const max = component.maxValues ?? 1;
            const label = component.label || component.placeholder || 'the select';
            if (component.required && count === 0) {
              setValidationError(`Please pick an option for: ${label}`);
              return;
            }
            if (count > 0 && count < min) {
              setValidationError(`Pick at least ${min} for: ${label}`);
              return;
            }
            if (count > max) {
              setValidationError(`Pick at most ${max} for: ${label}`);
              return;
            }
          }
          if (component.type === 'channel_select' && component.required && (formValues[component.customId] || []).length === 0) {
            setValidationError(`Pick a channel for ${component.label} in Discord: the web panel cannot change channels here.`);
            return;
          }
          if (component.type === 'checkbox_group') {
            const picked = formValues[component.customId] || [];
            if ((component.required || picked.length > 0) && picked.length < component.minValues) {
              setValidationError(`Pick at least ${component.minValues} for: ${component.label}`);
              return;
            }
            if (picked.length > component.maxValues) {
              setValidationError(`Pick at most ${component.maxValues} for: ${component.label}`);
              return;
            }
          }
          if (component.type === 'radio_group' && component.required && !formValues[component.customId]) {
            setValidationError(`Please pick an option for: ${component.label}`);
            return;
          }
          if (component.type === 'user_select' && component.required && (formValues[component.customId] || []).length === 0) {
            setValidationError(`Pick a user for ${component.label} in Discord: the web panel has no member list.`);
            return;
          }
        }
      }
    }

    // Validate JSON for config_json fields
    for (const [key, value] of Object.entries(formValues)) {
      if (key === 'config_json') {
        if (!value || value.trim() === '') {
          setValidationError('JSON configuration cannot be empty');
          return;
        }

        try {
          JSON.parse(value);
        } catch (err) {
          setValidationError(`Invalid JSON: ${err.message}`);
          return;
        }
      }
    }

    // Validate uploaded JSON files
    for (const file of Object.values(fileData).flat()) {
      if (file.name?.endsWith('.json')) {
        try {
          JSON.parse(new TextDecoder().decode(file.bytes));
        } catch (err) {
          setValidationError(`Invalid JSON in ${file.name}: ${err.message}`);
          return;
        }
      }
    }

    // Extract modal ID from custom ID (format: panel_{panelId}_modal_{modalId})
    const parts = modal.customId.split('_');
    const modalIndex = parts.indexOf('modal');
    const modalId = modalIndex !== -1 ? parts.slice(modalIndex + 1).join('_') : modal.customId;

    // Merge file data into form values as special format
    // The backend will recognize _file_ prefixed values as file uploads
    const submissionValues = { ...formValues };
    for (const row of (modal.components || [])) {
      for (const component of (row.components || [])) {
        if (component.customId && MODAL_PART_TYPES[component.type]) {
          submissionValues[`_type_${component.customId}`] = MODAL_PART_TYPES[component.type];
        }
      }
    }
    for (const [customId, files] of Object.entries(fileData)) {
      const one = files.length === 1;
      submissionValues[`_file_${customId}`] = one ? files[0].base64 : files.map(file => file.base64);
      submissionValues[`_filename_${customId}`] = one ? files[0].name : files.map(file => file.name);
      submissionValues[`_filetype_${customId}`] = one ? files[0].type : files.map(file => file.type);
    }

    if (new TextEncoder().encode(JSON.stringify(submissionValues)).length > WEB_SUBMIT_MAX_BYTES) {
      setValidationError('This pop-up holds more than the 15 KB the web panel can send, files at most 10 KB of it. Submit it in Discord.');
      return;
    }

    onSubmit(modalId, submissionValues);
  }

  return (
    <form onSubmit={handleSubmit} style={{ marginBottom: '20px' }}>
      <h3 style={{ marginBottom: '15px', color: '#fff' }}>{modal.title}</h3>

      {validationError && (
        <div style={{
          padding: '10px',
          marginBottom: '15px',
          backgroundColor: '#ed424520',
          border: '1px solid #ed4245',
          borderRadius: '4px',
          color: '#ed4245'
        }}>
          {validationError}
        </div>
      )}

      {modal.components && modal.components.map((row, rowIdx) => (
        <div key={rowIdx} style={{ marginBottom: '15px' }}>
          {row.components && row.components.map((component, compIdx) => {
            if (component.type === 'text_input') {
              const isTextarea = component.style === 2; // PARAGRAPH style
              const isJsonField = component.customId === 'config_json';
              const shownText = formValues[component.customId] !== undefined ? formValues[component.customId] : (component.value || '');

              return (
                <div key={compIdx} style={{ marginBottom: '15px' }}>
                  <label style={{
                    display: 'block',
                    marginBottom: '5px',
                    color: '#dcddde',
                    fontWeight: '500'
                  }}>
                    {component.label}
                    {component.required && <span style={{ color: '#ed4245' }}> *</span>}
                  </label>
                  {component.description && (
                    <p style={{ color: '#72767d', fontSize: '0.85em', marginBottom: '8px' }}>
                      {component.description}
                    </p>
                  )}

                  {isTextarea && isJsonField ? (
                    <JsonEditor
                      value={shownText}
                      onChange={(value) => handleInputChange(component.customId, value)}
                      disabled={executing}
                      maxLength={component.maxLength}
                    />
                  ) : isTextarea ? (
                    <textarea
                      value={shownText}
                      onChange={(e) => handleInputChange(component.customId, e.target.value)}
                      placeholder={component.placeholder}
                      required={component.required}
                      minLength={component.minLength}
                      maxLength={component.maxLength}
                      rows={5}
                      disabled={executing}
                      onKeyDown={(e) => {
                        // Tab key support - insert 2 spaces
                        if (e.key === 'Tab') {
                          e.preventDefault();
                          const start = e.target.selectionStart;
                          const end = e.target.selectionEnd;
                          const value = e.target.value;
                          const newValue = value.substring(0, start) + '  ' + value.substring(end);
                          handleInputChange(component.customId, newValue);
                          setTimeout(() => {
                            e.target.selectionStart = e.target.selectionEnd = start + 2;
                          }, 0);
                        }
                      }}
                      style={{
                        width: '100%',
                        padding: '10px',
                        borderRadius: '4px',
                        backgroundColor: '#40444b',
                        color: '#fff',
                        border: '1px solid #202225',
                        fontSize: '0.95em',
                        fontFamily: 'monospace',
                        resize: 'vertical'
                      }}
                    />
                  ) : (
                    <input
                      type="text"
                      value={shownText}
                      onChange={(e) => handleInputChange(component.customId, e.target.value)}
                      placeholder={component.placeholder}
                      required={component.required}
                      minLength={component.minLength}
                      maxLength={component.maxLength}
                      disabled={executing}
                      style={{
                        width: '100%',
                        padding: '10px',
                        borderRadius: '4px',
                        backgroundColor: '#40444b',
                        color: '#fff',
                        border: '1px solid #202225',
                        fontSize: '0.95em'
                      }}
                    />
                  )}

                  {component.maxLength && !isJsonField && (
                    <div style={{ fontSize: '0.8em', color: '#72767d', marginTop: '4px' }}>
                      {shownText.length} / {component.maxLength}
                    </div>
                  )}
                </div>
              );
            }
            // File Upload Component
            if (component.type === 'file_upload') {
              const selectedFiles = fileData[component.customId] || [];
              const selectedFile = selectedFiles.length === 0 ? null : {
                name: selectedFiles.map(file => file.name).join(', '),
                size: selectedFiles.reduce((sum, file) => sum + file.size, 0),
              };
              return (
                <div key={compIdx} style={{ marginBottom: '15px' }}>
                  <label style={{
                    display: 'block',
                    marginBottom: '5px',
                    color: '#dcddde',
                    fontWeight: '500'
                  }}>
                    {component.label}
                    {component.required && <span style={{ color: '#ed4245' }}> *</span>}
                  </label>
                  {component.description && (
                    <p style={{ color: '#72767d', fontSize: '0.85em', marginBottom: '8px' }}>
                      {component.description}
                    </p>
                  )}
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px'
                  }}>
                    <input
                      type="file"
                      accept={component.accept || '.json'}
                      multiple={(component.maxValues ?? 1) > 1}
                      onChange={(e) => handleFileChange(component.customId, e)}
                      disabled={executing}
                      ref={(el) => fileInputRefs.current[component.customId] = el}
                      style={{
                        display: 'none'
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRefs.current[component.customId]?.click()}
                      disabled={executing}
                      style={{
                        padding: '10px 15px',
                        backgroundColor: '#4f545c',
                        color: '#fff',
                        border: 'none',
                        borderRadius: '4px',
                        cursor: executing ? 'not-allowed' : 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        fontSize: '0.95em'
                      }}
                    >
                      <span>📁</span>
                      {selectedFile ? 'Change File' : 'Select File'}
                    </button>
                    {selectedFile && (
                      <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '8px 12px',
                        backgroundColor: '#3ba55d20',
                        border: '1px solid #3ba55d',
                        borderRadius: '4px',
                        color: '#3ba55d'
                      }}>
                        <span>✓</span>
                        <span style={{ color: '#dcddde' }}>{selectedFile.name}</span>
                        <span style={{ color: '#72767d', fontSize: '0.85em' }}>
                          ({Math.round(selectedFile.size / 1024)}KB)
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              );
            }
            // Select Menu (Dropdown) in Modal
            if (component.type === 'select') {
              return (
                <div key={compIdx} style={{ marginBottom: '15px' }}>
                  <label style={{
                    display: 'block',
                    marginBottom: '5px',
                    color: '#dcddde',
                    fontWeight: '500'
                  }}>
                    {component.label || component.placeholder || 'Select an option'}
                    {component.required && <span style={{ color: '#ed4245' }}> *</span>}
                  </label>
                  {component.description && (
                    <p style={{ color: '#72767d', fontSize: '0.85em', marginBottom: '8px' }}>
                      {component.description}
                    </p>
                  )}
                  {component.maxValues > 1 ? (() => {
                    const picked = Array.isArray(formValues[component.customId]) ? formValues[component.customId] : [];
                    const toggle = (value) => handleInputChange(
                      component.customId,
                      picked.includes(value) ? picked.filter(p => p !== value) : [...picked, value]
                    );
                    return (
                      <div style={{
                        backgroundColor: '#40444b', border: '1px solid #202225', borderRadius: '4px',
                        padding: '8px 10px', maxHeight: '220px', overflowY: 'auto',
                      }}>
                        {(component.options || []).map((option, optIdx) => (
                          <label key={optIdx} style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', color: '#dcddde', marginBottom: '6px', cursor: executing ? 'not-allowed' : 'pointer' }}>
                            <input
                              type="checkbox"
                              value={option.value}
                              checked={picked.includes(option.value)}
                              disabled={executing || component.disabled || (!picked.includes(option.value) && picked.length >= component.maxValues)}
                              onChange={() => toggle(option.value)}
                            />
                            <span>
                              {option.label}
                              {option.description && (
                                <span style={{ display: 'block', color: '#72767d', fontSize: '0.85em' }}>{option.description}</span>
                              )}
                            </span>
                          </label>
                        ))}
                      </div>
                    );
                  })() : (
                  <select
                    value={formValues[component.customId] || (component.options?.find(o => o.default)?.value) || ''}
                    onChange={(e) => handleInputChange(component.customId, e.target.value)}
                    disabled={executing || component.disabled}
                    style={{
                      width: '100%',
                      padding: '10px',
                      borderRadius: '4px',
                      backgroundColor: '#40444b',
                      color: '#fff',
                      border: '1px solid #202225',
                      fontSize: '0.95em',
                      cursor: executing ? 'not-allowed' : 'pointer'
                    }}
                  >
                    {!component.options?.some(o => o.default) && (
                      <option value="">{component.placeholder || '-- Select --'}</option>
                    )}
                    {component.options?.map((option, optIdx) => (
                      <option key={optIdx} value={option.value}>
                        {option.label}
                        {option.description ? ` - ${option.description}` : ''}
                      </option>
                    ))}
                  </select>
                  )}
                </div>
              );
            }
            // Role Select (populated from guild roles)
            if (component.type === 'role_select') {
              return (
                <div key={compIdx} style={{ marginBottom: '15px' }}>
                  <label style={{
                    display: 'block',
                    marginBottom: '5px',
                    color: '#dcddde',
                    fontWeight: '500'
                  }}>
                    {component.label || 'Select Role'}
                    {component.required && <span style={{ color: '#ed4245' }}> *</span>}
                  </label>
                  {component.description && (
                    <p style={{ color: '#72767d', fontSize: '0.85em', marginBottom: '8px' }}>
                      {component.description}
                    </p>
                  )}
                  {loadingRoles ? (
                    <div style={{ color: '#72767d', padding: '10px' }}>Loading roles...</div>
                  ) : availableRoles.length === 0 ? (
                    <div style={{ color: '#ed4245', padding: '10px' }}>
                      No roles available. Make sure a guild context is selected.
                    </div>
                  ) : component.maxValues > 1 ? (() => {
                    const picked = formValues[component.customId] || [];
                    const listed = [
                      ...(component.defaultValues || [])
                        .filter(id => !availableRoles.some(role => role.id === id))
                        .map(id => ({ id, label: `Role ${id}`, color: '#fff' })),
                      ...availableRoles.map(role => ({ id: role.id, label: `@${role.name}`, color: role.color ? `#${role.color.toString(16).padStart(6, '0')}` : '#fff' })),
                    ];
                    const toggle = (id) => handleInputChange(
                      component.customId,
                      picked.includes(id) ? picked.filter(p => p !== id) : [...picked, id]
                    );
                    return (
                      <div style={{
                        backgroundColor: '#40444b', border: '1px solid #202225', borderRadius: '4px',
                        padding: '8px 10px', display: 'flex', flexWrap: 'wrap', gap: '6px 14px',
                        maxHeight: '220px', overflowY: 'auto',
                      }}>
                        {listed.map(item => (
                          <label key={item.id} style={{
                            display: 'flex', alignItems: 'center', gap: '6px',
                            color: item.color, fontSize: '0.9em', cursor: executing ? 'not-allowed' : 'pointer',
                          }}>
                            <input type="checkbox" checked={picked.includes(item.id)}
                              disabled={executing || (!picked.includes(item.id) && picked.length >= component.maxValues)}
                              onChange={() => toggle(item.id)} />
                            <span>{item.label}</span>
                          </label>
                        ))}
                      </div>
                    );
                  })() : (
                    <select
                      value={formValues[component.customId] || ''}
                      onChange={(e) => handleInputChange(component.customId, e.target.value)}
                      disabled={executing}
                      required={component.required}
                      style={{
                        width: '100%',
                        padding: '10px',
                        borderRadius: '4px',
                        backgroundColor: '#40444b',
                        color: '#fff',
                        border: '1px solid #202225',
                        fontSize: '0.95em',
                        cursor: executing ? 'not-allowed' : 'pointer'
                      }}
                    >
                      <option value="">{component.placeholder || '-- Select a Role --'}</option>
                      {(component.defaultValues || [])
                        .filter(id => !availableRoles.some(role => role.id === id))
                        .map(id => (
                          <option key={id} value={id}>Role {id}</option>
                        ))}
                      {availableRoles.map((role) => (
                        <option key={role.id} value={role.id} style={{
                          color: role.color ? `#${role.color.toString(16).padStart(6, '0')}` : '#fff'
                        }}>
                          @{role.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              );
            }
            // Channel Select: shown read-only and submitted with the channels the pop-up picked, as an untouched Discord submit
            if (component.type === 'channel_select') {
              const stored = formValues[component.customId] || [];
              return (
                <div key={compIdx} style={{ marginBottom: '15px' }}>
                  <label style={{
                    display: 'block',
                    marginBottom: '5px',
                    color: '#dcddde',
                    fontWeight: '500'
                  }}>
                    {component.label || 'Select Channel'}
                    {component.required && <span style={{ color: '#ed4245' }}> *</span>}
                  </label>
                  {component.description && (
                    <p style={{ color: '#72767d', fontSize: '0.85em', marginBottom: '8px' }}>
                      {component.description}
                    </p>
                  )}
                  <div style={{ color: '#dcddde', padding: '10px', backgroundColor: '#2f3136', borderRadius: '4px' }}>
                    {stored.length === 0 ? 'None' : stored.map(id => {
                      const channel = availableChannels.find(c => c.id === id);
                      return channel ? `#${channel.name}` : `Channel ${id}`;
                    }).join(', ')}
                  </div>
                  <p style={{ color: '#72767d', fontSize: '0.85em', marginTop: '6px' }}>
                    Channels are changed from Discord or with Upload.
                  </p>
                </div>
              );
            }
            if (component.type === 'checkbox') {
              return (
                <div key={compIdx} style={{ marginBottom: '15px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#dcddde', fontWeight: '500', cursor: executing ? 'not-allowed' : 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={formValues[component.customId] === true}
                      onChange={(e) => handleInputChange(component.customId, e.target.checked)}
                      disabled={executing}
                    />
                    <span>{component.label}</span>
                  </label>
                  {component.description && (
                    <p style={{ color: '#72767d', fontSize: '0.85em', marginTop: '4px' }}>
                      {component.description}
                    </p>
                  )}
                </div>
              );
            }
            if (component.type === 'checkbox_group' || component.type === 'radio_group') {
              const isGroup = component.type === 'checkbox_group';
              const picked = formValues[component.customId];
              const isPicked = (value) => isGroup ? (picked || []).includes(value) : picked === value;
              const pick = (value) => handleInputChange(
                component.customId,
                isGroup ? (isPicked(value) ? picked.filter(p => p !== value) : [...(picked || []), value]) : value
              );
              return (
                <div key={compIdx} style={{ marginBottom: '15px' }}>
                  <label style={{
                    display: 'block',
                    marginBottom: '5px',
                    color: '#dcddde',
                    fontWeight: '500'
                  }}>
                    {component.label}
                    {component.required && <span style={{ color: '#ed4245' }}> *</span>}
                  </label>
                  {component.description && (
                    <p style={{ color: '#72767d', fontSize: '0.85em', marginBottom: '8px' }}>
                      {component.description}
                    </p>
                  )}
                  {(component.options || []).map((option, optIdx) => (
                    <label key={optIdx} style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', color: '#dcddde', marginBottom: '6px', cursor: executing ? 'not-allowed' : 'pointer' }}>
                      <input
                        type={isGroup ? 'checkbox' : 'radio'}
                        name={component.customId}
                        value={option.value}
                        checked={isPicked(option.value)}
                        onChange={() => pick(option.value)}
                        disabled={executing}
                      />
                      <span>
                        {option.label}
                        {option.description && (
                          <span style={{ display: 'block', color: '#72767d', fontSize: '0.85em' }}>{option.description}</span>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
              );
            }
            // User Select: the web panel has no member list, so it shows and submits the users the pop-up picked
            if (component.type === 'user_select') {
              const picked = formValues[component.customId] || [];
              return (
                <div key={compIdx} style={{ marginBottom: '15px' }}>
                  <label style={{
                    display: 'block',
                    marginBottom: '5px',
                    color: '#dcddde',
                    fontWeight: '500'
                  }}>
                    {component.label || 'Select User'}
                    {component.required && <span style={{ color: '#ed4245' }}> *</span>}
                  </label>
                  {component.description && (
                    <p style={{ color: '#72767d', fontSize: '0.85em', marginBottom: '8px' }}>
                      {component.description}
                    </p>
                  )}
                  <div style={{ color: '#dcddde', padding: '10px', backgroundColor: '#2f3136', borderRadius: '4px' }}>
                    {picked.length === 0 ? 'None' : picked.map(id => `User ${id}`).join(', ')}
                  </div>
                  <p style={{ color: '#72767d', fontSize: '0.85em', marginTop: '6px' }}>
                    Users are changed from Discord.
                  </p>
                </div>
              );
            }
            if (component.type === 'text_display') {
              return <V2TextDisplay key={compIdx} content={component.content} />;
            }
            // Any other part (discord_only or a type this form does not know) blocks the submit
            return (
              <div key={compIdx} style={{ marginBottom: '15px' }}>
                {component.label && (
                  <label style={{ display: 'block', marginBottom: '5px', color: '#dcddde', fontWeight: '500' }}>
                    {component.label}
                  </label>
                )}
                <div style={{ color: '#faa61a', padding: '10px', backgroundColor: '#2f3136', border: '1px solid #faa61a', borderRadius: '4px' }}>
                  This part works only in Discord. Open the pop-up in Discord to submit it.
                </div>
              </div>
            );
          })}
        </div>
      ))}

      <div style={{ display: 'flex', gap: '10px' }}>
        <button
          type="submit"
          disabled={executing || discordOnly}
          style={{
            padding: '10px 20px',
            backgroundColor: '#5865F2',
            color: '#fff',
            border: 'none',
            borderRadius: '4px',
            cursor: executing || discordOnly ? 'not-allowed' : 'pointer',
            opacity: executing || discordOnly ? 0.5 : 1,
            fontSize: '0.95em',
            fontWeight: '500'
          }}
        >
          {executing ? 'Submitting...' : 'Submit'}
        </button>
        <button
          type="button"
          onClick={() => onCancel && onCancel()}
          disabled={executing}
          style={{
            padding: '10px 20px',
            backgroundColor: '#4f545c',
            color: '#fff',
            border: 'none',
            borderRadius: '4px',
            cursor: executing ? 'not-allowed' : 'pointer',
            opacity: executing ? 0.5 : 1,
            fontSize: '0.95em',
            fontWeight: '500'
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

// Enhanced JSON Editor - Textarea with JSON formatting support
function JsonEditor({ value, onChange, disabled, maxLength }) {
  const { useRef } = React;
  const textareaRef = useRef(null);

  const safeValue = value || '';

  function handleKeyDown(e) {
    // Tab key support - insert 2 spaces
    if (e.key === 'Tab') {
      e.preventDefault();
      const textarea = textareaRef.current;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const newValue = safeValue.substring(0, start) + '  ' + safeValue.substring(end);
      onChange(newValue);

      setTimeout(() => {
        textarea.selectionStart = textarea.selectionEnd = start + 2;
      }, 0);
    }
  }

  return (
    <div>
      <textarea
        ref={textareaRef}
        value={safeValue}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={disabled}
        maxLength={maxLength}
        rows={20}
        style={{
          width: '100%',
          padding: '12px',
          borderRadius: '4px',
          backgroundColor: '#1e1e1e',
          color: '#d4d4d4',
          border: '1px solid #3c3c3c',
          fontSize: '13px',
          fontFamily: "'Consolas', 'Monaco', 'Courier New', monospace",
          lineHeight: '1.5',
          resize: 'vertical',
          tabSize: 2,
          whiteSpace: 'pre',
          overflowWrap: 'normal',
          overflowX: 'auto'
        }}
      />
      <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        fontSize: '0.8em',
        color: '#72767d',
        marginTop: '4px'
      }}>
        <span>Tab = 2 spaces</span>
        {maxLength && (
          <span>{safeValue.length} / {maxLength}</span>
        )}
      </div>
    </div>
  );
}
