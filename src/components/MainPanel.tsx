/**
 * MainPanel - the Quick Access panel content.
 * Kept deliberately clean: the tag lists, the library sync (button and
 * progress), a Settings button and the About info. The Settings button
 * swaps the whole panel for SettingsPanel (still inside the sidebar); its
 * Back button returns here.
 */

import React, { FC, useState, useEffect, useRef } from 'react';
import { call } from '@decky/api';
import { PanelSection, PanelSectionRow, ButtonItem, Navigation } from '@decky/ui';
import { FaCog, FaSync } from 'react-icons/fa';
import { TagStatistics, TaggedGame } from '../types';
import { TagIcon, TagType } from './TagIcon';
import { useTranslation, TranslationKey } from '../i18n';
import { CustomizableTagType, resolveTagLabel, resolveTagColor } from '../lib/tagCustomization';
import { usePluginSettings } from '../hooks/usePluginSettings';
import { useLibrarySync } from '../hooks/useLibrarySync';
import { FocusTarget, LIST_PAGE_SIZE, isFocusTarget, pageOf } from '../lib/pagedList';
import { SettingsPanel, focusFirstButton } from './SettingsPanel';

const BACKLOG_COLOR = '#888';

const TAG_LABEL_KEY: Record<string, TranslationKey> = {
  completed: 'tag.completed',
  in_progress: 'tag.in_progress',
  backlog: 'tag.backlog',
  mastered: 'tag.mastered',
  dropped: 'tag.dropped',
};

const TAG_DESCRIPTION_KEY: Record<string, TranslationKey> = {
  completed: 'tag.completed.desc',
  in_progress: 'tag.in_progress.desc',
  backlog: 'tag.backlog.desc',
  mastered: 'tag.mastered.desc',
  dropped: 'tag.dropped.desc',
};

type PanelView = 'lists' | 'settings' | 'returned';

// Opening any Dropdown in the Quick Access panel makes Steam hide the panel
// while the option menu (a popup in the main window) is up, which unmounts
// the plugin; it remounts once an option is picked. Remember the view
// outside React so that doesn't throw the user out of the settings.
// After a longer close (user left the panel) start on the lists again.
const RESTORE_VIEW_WITHIN_MS = 2 * 60 * 1000;
let lastView: PanelView = 'lists';
let lastUnmountAt = 0;

export const MainPanel: FC = () => {
  // 'returned' = back from settings: put focus on the Settings button again
  const [view, setView] = useState<PanelView>(() =>
    lastView === 'settings' && Date.now() - lastUnmountAt < RESTORE_VIEW_WITHIN_MS ? 'settings' : 'lists'
  );
  // Restored after a remount: Steam puts focus back itself, don't jump to Back
  const [restored] = useState(view === 'settings');

  useEffect(() => {
    lastView = view;
  }, [view]);
  useEffect(() => () => {
    lastUnmountAt = Date.now();
  }, []);

  return view === 'settings'
    ? <SettingsPanel onBack={() => setView('returned')} focusBack={!restored} />
    : <TagListsPanel onOpenSettings={() => setView('settings')} focusSettings={view === 'returned'} />;
};

const TagListsPanel: FC<{ onOpenSettings: () => void; focusSettings: boolean }> = ({ onOpenSettings, focusSettings }) => {
  const { t } = useTranslation();
  const { settings } = usePluginSettings({ reloadOnChange: true });

  const [stats, setStats] = useState<TagStatistics | null>(null);
  const [taggedGames, setTaggedGames] = useState<TaggedGame[]>([]);
  const [backlogGames, setBacklogGames] = useState<TaggedGame[]>([]);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});
  const [loadingBacklog, setLoadingBacklog] = useState(false);
  // How many rows each open list shows, and the first row added by "Show more"
  const [shownCount, setShownCount] = useState<Record<string, number>>({});
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null);
  const focusMarkerRef = useRef<HTMLDivElement>(null);

  const prevStatsRef = useRef<string>('');
  const prevGamesRef = useRef<string>('');
  const containerRef = useRef<HTMLDivElement>(null);
  const settingsButtonRef = useRef<HTMLDivElement>(null);

  useEffect(() => (focusSettings ? focusFirstButton(settingsButtonRef.current) : undefined), []);

  const smartUpdateUI = async () => {
    try {
      const statsResult = await call<[], { success: boolean; stats: TagStatistics }>('get_tag_statistics');
      if (statsResult.success && JSON.stringify(statsResult.stats) !== prevStatsRef.current) {
        prevStatsRef.current = JSON.stringify(statsResult.stats);
        setStats(statsResult.stats);
      }

      const gamesResult = await call<[], { success: boolean; games: TaggedGame[] }>('get_all_tags_with_names');
      if (gamesResult.success) {
        const fingerPrint = JSON.stringify(gamesResult.games.map(g => g.appid).sort());
        if (fingerPrint !== prevGamesRef.current) {
          prevGamesRef.current = fingerPrint;
          setTaggedGames(gamesResult.games);
        }
      }
    } catch (err) {}
  };

  // Sync button + progress; also follows the automatic startup sync and
  // refreshes the lists as tags change.
  const { syncing, message, syncLibrary } = useLibrarySync(smartUpdateUI);

  useEffect(() => {
    if (containerRef.current && !focusSettings) {
      containerRef.current.scrollIntoView({ block: 'start' });
    }

    smartUpdateUI();
    const interval = setInterval(smartUpdateUI, 10000);
    return () => clearInterval(interval);
  }, []);

  // Without this the focus stays on the button below the new rows, and the
  // player would have to scroll back up to read them.
  useEffect(() => {
    if (focusTarget) {
      return focusFirstButton(focusMarkerRef.current?.nextElementSibling as HTMLElement | null);
    }
    return undefined;
  }, [focusTarget]);

  const toggleSection = async (tagType: string) => {
    const willExpand = !expandedSections[tagType];
    setExpandedSections(prev => ({ ...prev, [tagType]: willExpand }));
    // A list opens with its first page again
    setShownCount(prev => ({ ...prev, [tagType]: LIST_PAGE_SIZE }));
    setFocusTarget(null);

    // Loaded on every opening, because a sync moves games out of Backlog. The
    // old rows stay until the new list arrives, so page and focus stay too.
    if (tagType === 'backlog' && willExpand) {
      setLoadingBacklog(true);
      try {
        const res = await call<[], { success: boolean; games: TaggedGame[] }>('get_backlog_games');
        if (res.success) setBacklogGames(res.games);
      } finally {
        setLoadingBacklog(false);
      }
    }
  };

  const groupedGames = taggedGames.reduce((acc, g) => {
    if (!acc[g.tag]) acc[g.tag] = [];
    acc[g.tag].push(g);
    return acc;
  }, {} as Record<string, TaggedGame[]>);

  return (
    <div ref={containerRef} style={styles.container}>
      <div style={styles.section}>
        <h3 style={styles.sectionTitle}>{t('settings.library')} ({stats?.total || 0})</h3>
        <PanelSection>
          {(['in_progress', 'completed', 'mastered', 'dropped', 'backlog'] as TagType[]).map(tagType => {
            const isBacklog = tagType === 'backlog';
            const games = isBacklog ? backlogGames : (groupedGames[tagType!] || []);
            const count = isBacklog ? (stats?.backlog || 0) : games.length;
            const isExpanded = !!expandedSections[tagType!];
            const page = pageOf(games, shownCount[tagType!]);
            const isEmpty = games.length === 0 && !(isBacklog && loadingBacklog);
            const label = isBacklog ? t(TAG_LABEL_KEY[tagType!]) : resolveTagLabel(tagType as CustomizableTagType, settings, t);
            const color = isBacklog ? BACKLOG_COLOR : resolveTagColor(tagType as CustomizableTagType, settings);

            return (
              <React.Fragment key={tagType}>
                <PanelSectionRow>
                  <ButtonItem layout="below" onClick={() => toggleSection(tagType!)}>
                    <div style={styles.tagSectionContent}>
                      <div style={styles.tagSectionLeft}>
                        <TagIcon type={tagType} size={18} color={isBacklog ? undefined : color} />
                        <span style={styles.tagSectionTitle}>{label}</span>
                      </div>
                      <div style={styles.tagSectionRight}>
                        <span style={{ ...styles.tagCount, color }}>{count}</span>
                        <span style={styles.expandIcon}>{isExpanded ? '−' : '+'}</span>
                      </div>
                    </div>
                  </ButtonItem>
                </PanelSectionRow>

                {isExpanded && (
                  <div style={styles.tagDescription}>
                    {t(TAG_DESCRIPTION_KEY[tagType!], tagType === 'mastered' ? { threshold: settings.mastered_threshold } : undefined)}
                  </div>
                )}

                {isExpanded && page.visible.map(game => (
                  <React.Fragment key={game.appid}>
                    {isFocusTarget(focusTarget, tagType!, game.appid) && <div ref={focusMarkerRef} />}
                    <PanelSectionRow>
                      <ButtonItem
                        layout="below"
                        onClick={() => { Navigation.Navigate(`/library/app/${game.appid}`); Navigation.CloseSideMenus(); }}
                        {...({ style: { width: '100%', overflow: 'hidden' } } as object)}
                      >
                        <div style={{ display: 'table', tableLayout: 'fixed', width: '100%' }}>
                          <div style={styles.gameItemContent}>
                            <span style={{ ...styles.smallDot, backgroundColor: (game.tag as string) === 'backlog' ? BACKLOG_COLOR : resolveTagColor(game.tag as CustomizableTagType, settings) }} />
                            <span style={styles.gameName}>{game.game_name}</span>
                            {game.is_manual && <span style={styles.manualBadge}>{t('settings.manual')}</span>}
                          </div>
                        </div>
                      </ButtonItem>
                    </PanelSectionRow>
                  </React.Fragment>
                ))}
                {isExpanded && page.left > 0 && (
                  <PanelSectionRow>
                    <ButtonItem
                      layout="below"
                      onClick={() => {
                        setFocusTarget({ section: tagType!, appid: games[page.visible.length].appid });
                        setShownCount(prev => ({ ...prev, [tagType!]: page.visible.length + LIST_PAGE_SIZE }));
                      }}
                    >
                      {t('settings.showMore', { count: page.left })}
                    </ButtonItem>
                  </PanelSectionRow>
                )}
                {isExpanded && isEmpty && <div style={styles.emptySection}>{t('settings.noGamesFound')}</div>}
              </React.Fragment>
            );
          })}
        </PanelSection>
      </div>

      <PanelSection title={t('sync.section')}>
        {message && <div style={styles.message}>{message}</div>}
        <PanelSectionRow>
          <ButtonItem layout="below" description={t('sync.desc')} onClick={syncLibrary} disabled={syncing}>
            <div style={styles.iconButton}>
              <FaSync />
              <span>{syncing ? t('sync.buttonBusy') : t('sync.button')}</span>
            </div>
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>

      <PanelSection>
        <PanelSectionRow>
          <div ref={settingsButtonRef} style={{ width: '100%' }}>
            <ButtonItem layout="below" onClick={onOpenSettings}>
              <div style={styles.iconButton}>
                <FaCog />
                <span>{t('settings.openSettings')}</span>
              </div>
            </ButtonItem>
          </div>
        </PanelSectionRow>
      </PanelSection>

      <PanelSection title={t('settings.about')}>
        <div style={styles.about}>
          <p style={styles.aboutLine}>Deck Progress Tracker</p>
          <p style={styles.aboutLine}>{__PLUGIN_VERSION__}</p>
          <p style={styles.aboutLine}>{t('settings.aboutDataSource')}</p>
        </div>
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={() => Navigation.NavigateToExternalWeb('https://patreon.com/DeckProgressTracker')}>
            {t('settings.supportPatreon')}
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>
    </div>
  );
};

const styles: Record<string, React.CSSProperties> = {
  container: { paddingTop: '16px', color: 'white', width: '100%', maxWidth: '100%', overflow: 'hidden' },
  message: { padding: '12px', backgroundColor: 'rgba(102, 126, 234, 0.2)', borderRadius: '4px', marginBottom: '8px', fontSize: '14px', border: '1px solid rgba(102, 126, 234, 0.5)' },
  section: { marginBottom: '8px', paddingBottom: '16px', borderBottom: '1px solid #333', width: '100%', overflow: 'hidden' },
  sectionTitle: { margin: '0 0 12px 0', fontSize: '16px', fontWeight: 'bold', color: '#aaa', marginLeft: '16px' },
  gameItemContent: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%', overflow: 'hidden', flexFlow: 'row nowrap' },
  smallDot: { width: '8px', height: '8px', borderRadius: '50%', flexShrink: 0 },
  gameName: { fontSize: '13px', color: 'inherit', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: 'inline-block', verticalAlign: 'middle', maxWidth: 'calc(100% - 40px)', flexShrink: 1 },
  manualBadge: { fontSize: '10px', color: '#888', backgroundColor: '#333', padding: '2px 6px', borderRadius: '3px', flexShrink: 0 },
  tagSectionContent: { width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
  tagSectionLeft: { display: 'flex', alignItems: 'center', gap: '10px' },
  tagSectionRight: { display: 'flex', alignItems: 'center', gap: '12px' },
  tagSectionTitle: { fontWeight: 'bold' },
  tagCount: { fontSize: '16px', fontWeight: 'bold' },
  expandIcon: { fontSize: '18px', color: '#888', width: '20px', textAlign: 'center' },
  emptySection: { padding: '12px 16px', color: '#666', fontSize: '13px', fontStyle: 'italic' },
  tagDescription: { padding: '8px 16px 12px 16px', color: '#999', fontSize: '12px', fontStyle: 'italic', borderBottom: '1px solid #2a2a2a' },
  iconButton: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' },
  about: { fontSize: '14px', lineHeight: '1.6', marginLeft: '16px', marginRight: '16px' },
  aboutLine: { margin: '8px 0', color: '#ccc' },
};
