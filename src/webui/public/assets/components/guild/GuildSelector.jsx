// Guild Selector Component - Select which guild to manage

var { useState, useEffect } = React;

const GUILD_ROLE_LABELS = { owner: 'Owner', admin: 'Admin', member: 'Member' };
const guildOpensPanel = (guild) => guild.role === 'owner' || guild.role === 'admin';

function GuildSelector({ user, onGuildSelected, onLogout }) {
  const [guilds, setGuilds] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [logoutError, setLogoutError] = useState(null);

  useEffect(() => {
    loadGuilds();
  }, []);

  // After guilds load, if the URL carried a guild id (path /guild/{id}
  // or legacy ?guildId= query), auto-pick that guild instead of forcing
  // the user through the grid. Drops them back into context with one
  // fewer click after Stripe redirects, refreshes, or shared deep links.
  useEffect(() => {
    if (loading || !guilds.length) return;
    let wantedGuildId;
    const segments = (window.location.pathname || '/').split('/').filter(Boolean);
    if (segments[0] === 'guild' && segments[1]) wantedGuildId = decodeURIComponent(segments[1]);
    if (!wantedGuildId) {
      wantedGuildId = new URLSearchParams(window.location.search).get('guildId');
    }
    if (!wantedGuildId) return;
    const match = guilds.find(g => g.id === wantedGuildId);
    if (match && guildOpensPanel(match)) onGuildSelected(match);
  }, [loading, guilds]);

  const loadGuilds = async () => {
    try {
      setLoading(true);
      setError(null);

      const result = await guildApi.getGuilds();

      if (result.success) {
        setGuilds(result.guilds || []);
        setNotice(result.notice || null);
      } else {
        setError(result.error || 'Failed to load guilds');
      }
    } catch (err) {
      console.error('Error loading guilds:', err);
      setError('Failed to load guilds');
    } finally {
      setLoading(false);
    }
  };

  const handleLogout = async () => {
    try {
      setLogoutError(null);
      const result = await guildApi.logout();
      if (result && result.success) {
        window.location.reload();
        return;
      }
      setLogoutError((result && result.error) || 'Logout could not be confirmed');
    } catch (err) {
      console.error('Logout error:', err);
      setLogoutError('Logout could not be confirmed');
    }
  };

  const getGuildIcon = (guild) => {
    if (guild.icon) {
      return `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png`;
    }
    return null;
  };

  const getGuildPlaceholder = (guild) => guild.name.charAt(0).toUpperCase();

  if (loading) {
    return (
      <div className="guild-selector-loading">
        <div className="spinner"></div>
        <p>Loading your guilds...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="guild-selector-error">
        <h2>Error Loading Guilds</h2>
        <p>{error}</p>
        <button onClick={loadGuilds}>Retry</button>
        <button onClick={handleLogout}>Logout</button>
        {logoutError && <p className="error-message">{logoutError}</p>}
      </div>
    );
  }

  if (guilds.length === 0) {
    return (
      <div className="guild-selector-empty">
        <h2>No Guilds Available</h2>
        {notice && <p className="guild-selector-notice">{notice}</p>}
        <p>None of your servers has this bot in it.</p>
        <p>Once the bot is added to a server you are in, it is listed here with your role there.</p>
        <button onClick={handleLogout}>Logout</button>
        {logoutError && <p className="error-message">{logoutError}</p>}
      </div>
    );
  }

  return (
    <div className="guild-selector">
      {notice && <p className="guild-selector-notice">{notice}</p>}
      <div className="guild-selector-header">
        <div className="user-info">
          {user.avatar ? (
            <img
              src={`https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`}
              alt={user.username}
              className="user-avatar"
            />
          ) : (
            <div className="user-avatar-placeholder">
              {(user.username || 'U').charAt(0).toUpperCase()}
            </div>
          )}
          <div>
            <strong>{user.username || 'Unknown User'}</strong>
            {user.discriminator && user.discriminator !== '0' && <span>#{user.discriminator}</span>}
          </div>
        </div>
        <button onClick={handleLogout} className="logout-button">Logout</button>
        {logoutError && <p className="error-message">{logoutError}</p>}
      </div>

      <div className="guild-selector-content">
        <h2>Your servers</h2>
        <p>The servers you share with this bot, with your role in each. Its admins and its owner open a server's control panel.</p>

        <div className="guild-list">
          {guilds.map(guild => (
            <div
              key={guild.id}
              className={guildOpensPanel(guild) ? 'guild-card' : 'guild-card guild-card-member'}
              onClick={guildOpensPanel(guild) ? () => onGuildSelected(guild) : undefined}
            >
              {getGuildIcon(guild) ? (
                <img
                  src={getGuildIcon(guild)}
                  alt={guild.name}
                  className="guild-icon"
                />
              ) : (
                <div className="guild-icon-placeholder">
                  {getGuildPlaceholder(guild)}
                </div>
              )}
              <div className="guild-info">
                <strong>{guild.name}</strong>
                <span className="guild-role">{GUILD_ROLE_LABELS[guild.role] || 'Member'}</span>
                <span className="guild-id">ID: {guild.id}</span>
                {!guildOpensPanel(guild) && <span className="guild-member-note">Only this server's admins and its owner open its control panel.</span>}
              </div>
              {guildOpensPanel(guild) && <div className="guild-arrow">→</div>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
