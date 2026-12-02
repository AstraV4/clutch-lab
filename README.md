# Clutch Lab

Guide Valorant en français : agents, lineups vidéo, smokes, setups, calculateur d'économie et tracker de joueurs.

## Fichiers
- `index.html` : le site
- `server.js` : petit serveur Node sans dépendance (sert le site compressé + `/api/tracker` et `/api/leaderboard`)
- `sw.js`, `manifest.webmanifest`, `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png` : appli installable sur téléphone et mode hors-ligne
- `package.json`, `package-lock.json`, `Dockerfile`

## Déployer sur Railway
1. Mets tous ces fichiers à la racine du dépôt GitHub.
2. Railway lance `npm start` → `node server.js`.
3. Tracker : ajoute la variable `HENRIK_API_KEY` (clé gratuite sur https://api.henrikdev.xyz/dashboard) dans Railway → Variables, puis redéploie.
   Sans clé, le site marche normalement ; seul le tracker affiche « pas encore activé ».

## Vérifier que tout marche
Ouvre `https://lvtm.lol/api/status` dans ton navigateur :
- si tu vois `"serveur": "Clutch Lab OK"`, le nouveau serveur tourne ;
- `"tracker_cle_valide": "oui"` veut dire que le tracker est prêt.
Si la page affiche le site ou « Introuvable », Railway utilise encore l'ancien `package.json` : remplace-le.

## Connexion avec le compte Riot (RSO)
Le code est prêt ; il s'active tout seul quand ces variables sont dans Railway :
- `RSO_CLIENT_ID` et `RSO_CLIENT_SECRET` : donnés par Riot après validation de ta demande
- `SESSION_SECRET` : déjà présent dans tes variables
- `RIOT_API_KEY` (optionnel) : ta clé Production Riot, pour détecter la région du joueur
- `RSO_REDIRECT_URI` (optionnel) : par défaut `https://<ton-domaine>/auth/riot/callback`

Adresse de retour à déclarer chez Riot : `https://lvtm.lol/auth/riot/callback`.
Sans ces variables, le site propose « C'est mon compte » (Riot ID enregistré sur l'appareil).

## Limites de la clé gratuite
Une recherche coûte environ 14 requêtes à l'API (compte, rang, historique, 10 matchs).
Avec la clé gratuite, ça fait quelques recherches par minute pour tout le site. Le serveur garde les résultats 3 minutes
et affiche « réessaie dans X secondes » si la limite est atteinte. Si ton site a beaucoup de visiteurs, demande une clé
« Advanced » (gratuite aussi) depuis le dashboard HenrikDev.

Ne partage jamais ta clé : elle reste uniquement dans les variables Railway.

Site non officiel, non approuvé par Riot Games.
