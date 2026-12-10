<?php
/**
 * Front door for scientistcloud.com. Explains the portal and offers
 * the public datasets and the signed-in account. Does not start Auth0.
 */
require_once(__DIR__ . '/includes/session_cookie_params.php');
if (session_status() !== PHP_SESSION_ACTIVE) {
    session_start();
}
require_once(__DIR__ . '/config.php');
require_once(__DIR__ . '/includes/auth.php');

$user = getCurrentUser();
if ($user) {
    header('Location: index.php');
    exit;
}
?>
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>ScientistCloud</title>
    <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css" rel="stylesheet">
    <link href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css" rel="stylesheet">
    <style>
        :root {
            --sc-purple: #4E477F;
            --sc-purple-deep: #3c3568;
            --sc-lilac: #B5AEDF;
        }
        body {
            margin: 0;
            min-height: 100vh;
            color: #1c1a29;
            background:
                radial-gradient(900px 420px at 10% -10%, rgba(181, 174, 223, 0.55), transparent 60%),
                linear-gradient(180deg, #f7f5fb 0%, #ffffff 42%);
            font-family: "Segoe UI", Tahoma, Geneva, Verdana, sans-serif;
        }
        .wrap {
            max-width: 980px;
            margin: 0 auto;
            padding: 48px 24px 64px;
        }
        .brand {
            display: flex;
            align-items: center;
            gap: 16px;
        }
        .brand img {
            width: 84px;
            height: auto;
        }
        h1 {
            font-size: 2.4rem;
            font-weight: 650;
            letter-spacing: -0.03em;
            margin: 0;
            color: var(--sc-purple);
        }
        .lede {
            font-size: 1.15rem;
            max-width: 42rem;
            margin: 22px 0 28px;
            line-height: 1.5;
        }
        .actions {
            display: flex;
            flex-wrap: wrap;
            gap: 12px;
            margin-bottom: 18px;
        }
        .btn-sc {
            background: var(--sc-purple);
            border-color: var(--sc-purple);
            color: white;
            padding: 0.65rem 1.15rem;
        }
        .btn-sc:hover {
            background: var(--sc-purple-deep);
            border-color: var(--sc-purple-deep);
            color: white;
        }
        .btn-sc-outline {
            color: var(--sc-purple);
            border-color: var(--sc-purple);
            padding: 0.65rem 1.15rem;
        }
        .btn-sc-outline:hover {
            background: var(--sc-purple);
            color: white;
        }
        .links {
            display: flex;
            flex-wrap: wrap;
            gap: 18px;
            margin: 8px 0 36px;
        }
        .links a {
            color: var(--sc-purple-deep);
            text-decoration: none;
        }
        .links a:hover {
            text-decoration: underline;
        }
        .grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
            gap: 16px;
        }
        .card-sc {
            background: white;
            border: 1px solid #e4e0f0;
            border-radius: 14px;
            padding: 18px 18px 16px;
            box-shadow: 0 8px 24px rgba(78, 71, 127, 0.06);
        }
        .card-sc h2 {
            font-size: 1.05rem;
            margin: 0 0 8px;
            color: var(--sc-purple);
        }
        .card-sc p {
            margin: 0;
            color: #3d3a4d;
            line-height: 1.45;
        }
        .plans {
            margin-top: 36px;
            color: #3d3a4d;
            font-size: 0.95rem;
            line-height: 1.5;
        }
        .plans h2 {
            font-size: 1.15rem;
            color: var(--sc-purple);
        }
    </style>
</head>
<body>
    <main class="wrap">
        <div class="brand">
            <img src="assets/images/scientistcloud-logo.png" alt="ScientistCloud">
            <h1>ScientistCloud</h1>
        </div>
        <p class="lede">
            Store and view large scientific datasets in the browser.
            ScientistCloud streams multi-dimensional (2D, 3D, 4D, etc.) multi-resolution data, so you can
            explore a dataset without downloading the whole file.
        </p>
        <div class="actions">
            <a class="btn btn-sc" href="login.php">Sign in</a>
            <a class="btn btn-outline-secondary btn-sc-outline" href="public/index.php">Browse public data</a>
        </div>
        <nav class="links" aria-label="More about ScientistCloud">
            <a href="docs.php"><i class="fas fa-book"></i> Documentation</a>
            <a href="https://youtu.be/5DFxVKusfQM" target="_blank" rel="noopener"><i class="fab fa-youtube"></i> Videos</a>
            <a href="mailto:support@visus.net"><i class="fas fa-envelope"></i> support@visus.net</a>
        </nav>
        <section class="grid">
            <article class="card-sc">
                <h2>Stream the data</h2>
                <p>Open a slice or a volume and move through it at the resolution you need. A local cache keeps the view responsive, and the lasting copy stays in cloud storage.</p>
            </article>
            <article class="card-sc">
                <h2>Share it</h2>
                <p>Publish a dataset for anyone, or keep it on your account and share it with a person or a team. Public viewers do not need to sign in.</p>
            </article>
            <article class="card-sc">
                <h2>Keep your workflow</h2>
                <p>Upload files, link cloud storage, or call the portal from Python and Jupyter. Custom installations are available.</p>
            </article>
        </section>
        <section class="plans">
            <h2>Storage</h2>
            <p>
                A limited number of accounts are free for one year, with 10&nbsp;TB of disk space and unlimited streaming.
                More space and team sharing are available by the terabyte per month, including one warm copy and up to two archival backups.
                There is no egress charge. Contact support@visus.net for a custom or private installation.
            </p>
        </section>
    </main>
</body>
</html>
